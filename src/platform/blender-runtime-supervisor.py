"""Own/reap the Blender probe tree; keep the guardian outside renderer budgets."""
import ctypes
import json
import os
from pathlib import Path
import resource
import shutil
import signal
import socket
import sys
import time

sys.dont_write_bytecode = True
from render_worker_cgroup import RenderCgroup, ResourceError, fork_in_group


def owned_children():
    pid = os.getpid()
    children = []
    # A detached descendant will reparent here. Never signal arbitrary renderer PIDs.
    for entry in os.scandir("/proc"):
        if not entry.name.isdecimal():
            continue
        try:
            with open(entry.path + "/status", encoding="utf8", errors="replace") as file:
                parent = next((line for line in file if line.startswith("PPid:")), None)
            if parent and int(parent.split()[1]) == pid:
                children.append(int(entry.name))
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
    return children


def drain_children(group):
    try:
        if group:
            group.kill()
    finally:
        while True:
            for pid in owned_children():
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            try:
                while os.waitpid(-1, os.WNOHANG)[0]:
                    pass
            except ChildProcessError:
                return
            time.sleep(0.01)


def main(expected_parent, directory, config):
    stop_requested = False

    def stop(_sig, _frame):
        nonlocal stop_requested
        stop_requested = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    group = None
    failure = None
    before = time.monotonic()
    report = {
        "guardianPid": os.getpid(), "networkMode": None, "guardianNetworkNamespace": None,
        "resources": {"enforcement": "cgroup-v2" if config.get("cgroupParent") else "rlimit-cpu",
                      "cpuTimeMs": config["cpuTimeMs"]},
        "cleanup": {"descendantsReaped": False, "cgroupRemoved": None},
    }
    if not config.get("cgroupParent"):
        report["resources"]["processCpuLimitSeconds"] = (config["cpuTimeMs"] + 999) // 1000

    def fail(code, message):
        return {"code": "BLENDER_RUNTIME_" + code, "message": str(message)[:768]}

    def resource_failure(error):
        suffix = {
            "RENDER_WORKER_RESOURCE_UNAVAILABLE": "RESOURCE_UNAVAILABLE",
            "RENDER_WORKER_RESOURCE_ACCOUNTING": "RESOURCE_ACCOUNTING",
            "RENDER_WORKER_CPU_TIME_LIMIT": "CPU_LIMIT",
            "RENDER_WORKER_MEMORY_LIMIT": "MEMORY_LIMIT",
            "RENDER_WORKER_CLEANUP": "CLEANUP",
        }.get(error.code, "RESOURCE_ACCOUNTING")
        return fail(suffix, error)

    def exec_probe():
        try:
            # stderr is relayed/drained by Node. Keep guardian stdout a bounded JSON protocol.
            os.dup2(2, 1)
            resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
            resource.setrlimit(resource.RLIMIT_FSIZE, (2 * 1024 * 1024, 2 * 1024 * 1024))
            if not group:
                seconds = report["resources"]["processCpuLimitSeconds"]
                resource.setrlimit(resource.RLIMIT_CPU, (seconds, seconds + 1))
            os.chdir(directory)
            workload = config["workload"]
            if workload == "probe":
                script = "blender-runtime-fixture.py"
                args = [directory, "stress-cpu" if config["stressCpu"] else "render"]
            elif workload == "shared-shot":
                script = "blender-shared-shot.py"
                args = [directory]
            else:
                raise ValueError("Unknown built-in Blender workload")
            argv = [config["binary"], "--background", "--factory-startup", "--disable-autoexec", "--offline-mode",
                    "--threads", "1", "--python-exit-code", "17", "--python",
                    str(Path(__file__).with_name(script).resolve()), "--", *args]
            if report["networkMode"] == "created":
                argv = ["/usr/bin/unshare", "--user", "--map-current-user", "--net", "--", *argv]
            # Do not inherit display, package, plugin, request, credential or proxy variables.
            clean_env = {
                "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "TZ": "UTC",
                "HOME": directory, "TMPDIR": directory, "TMP": directory, "TEMP": directory,
                "XDG_CONFIG_HOME": directory, "XDG_CACHE_HOME": directory, "XDG_DATA_HOME": directory,
                "PYTHONNOUSERSITE": "1", "OMP_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1",
            }
            os.execve(argv[0], argv, clean_env)
        except BaseException as error:
            print("Blender probe launch failed:", str(error)[:512], file=sys.stderr, flush=True)
            os._exit(70)

    try:
        libc = ctypes.CDLL(None, use_errno=True)
        for option, value in ((36, 1), (1, signal.SIGTERM)):  # CHILD_SUBREAPER, PDEATHSIG
            if libc.prctl(option, value, 0, 0, 0):
                raise OSError(ctypes.get_errno(), "Could not configure Blender guardian")
        owned_children()
        if os.getppid() != expected_parent or stop_requested:
            failure = fail("CANCELLED", "The probe lost its parent before launch")
        else:
            report["guardianNetworkNamespace"] = os.readlink("/proc/self/ns/net")
            inherited = sorted(name for _, name in socket.if_nameindex()) == ["lo"]
            report["networkMode"] = "inherited" if inherited else "created"
            if not inherited and not os.access("/usr/bin/unshare", os.X_OK):
                failure = fail("OFFLINE", "A private network namespace is required; /usr/bin/unshare was unavailable")
        if failure is None and config.get("cgroupParent"):
            group = RenderCgroup(config["cgroupParent"], {
                "cpuMillicores": 1000, "cpuTimeMs": config["cpuTimeMs"], "memoryBytes": config["memoryBytes"],
            })
            report["cleanup"]["cgroupRemoved"] = False
            report["resources"].update({
                "cpuMax": group.read("cpu.max"), "memoryBytes": int(group.read("memory.max")),
                "memorySwapMax": group.read("memory.swap.max"),
            })
        if failure is None:
            if group:
                renderer = fork_in_group(group, exec_probe)
            else:
                renderer = os.fork()
                if renderer == 0:
                    exec_probe()
                    os._exit(70)
            report["rendererPid"] = renderer
            while True:
                pid, status, usage = os.wait4(renderer, os.WNOHANG)
                if group:
                    observed = group.sample()
                    report["resources"].update(observed)
                    group.check(observed)
                if pid != 0:
                    result = os.waitstatus_to_exitcode(status)
                    if not group:
                        report["resources"]["cpuUsageUsec"] = str(round((usage.ru_utime + usage.ru_stime) * 1000000))
                    if result == -signal.SIGXCPU and not group:
                        failure = fail("CPU_LIMIT", "Blender exceeded its process CPU-seconds limit")
                    elif result != 0:
                        failure = fail("EXECUTION", f"Blender or its namespace launcher exited with status {result}")
                    break
                if stop_requested or os.getppid() != expected_parent:
                    failure = fail("CANCELLED", "Blender probe received a stop request")
                    break
                if (time.monotonic() - before) * 1000 >= config["timeoutMs"]:
                    failure = fail("TIMEOUT", "Blender probe exceeded its wall-clock deadline")
                    break
                time.sleep(0.01)
    except ResourceError as error:
        failure = resource_failure(error)
    except (OSError, ValueError) as error:
        failure = fail("START", error)
    finally:
        try:
            drain_children(group)
            report["cleanup"]["descendantsReaped"] = True
            if group:
                observed = group.sample()
                report["resources"].update(observed)
                # Account for an OOM or CPU-limit race when Blender is reaped first.
                if failure is None or failure["code"] == "BLENDER_RUNTIME_EXECUTION":
                    group.check(observed)
        except ResourceError as error:
            failure = resource_failure(error)
        except OSError as error:
            failure = fail("CLEANUP", error)
        finally:
            if group:
                try:
                    group.close()
                    report["cleanup"]["cgroupRemoved"] = True
                except ResourceError as error:
                    failure = resource_failure(error)
        if failure:
            report["failure"] = failure
        print(json.dumps(report, separators=(",", ":")), flush=True)
    return 1 if failure else 0


if __name__ == "__main__":
    parent = int(sys.argv[1])
    path = sys.argv[2]
    try:
        sys.exit(main(parent, path, json.loads(sys.argv[3])))
    finally:
        if os.getppid() != parent:
            shutil.rmtree(path, ignore_errors=True)
