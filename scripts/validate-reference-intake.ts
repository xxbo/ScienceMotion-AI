import { readFile } from "node:fs/promises";
import { validateReferenceIntake } from "../src/platform/reference-intake";

async function main(args: string[]): Promise<number> {
  if (args.length !== 1) {
    console.error("Usage: npm run validate:reference-intake -- <intake.json>");
    return 2;
  }

  let bytes: Buffer;
  try { bytes = await readFile(args[0]); }
  catch {
    console.error("Cannot read the specified reference-intake file.");
    return 1;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch {
    console.error("Invalid UTF-8 JSON in the specified reference-intake file.");
    return 1;
  }

  const result = validateReferenceIntake(parsed);
  if (!result.ok) {
    for (const issue of result.diagnostics) {
      const first = issue.firstPath ? " First occurrence at " + issue.firstPath + "." : "";
      console.error(issue.code + " " + (issue.path || "/") + " — " + issue.message + first);
    }
    return 1;
  }
  console.log("Valid reference intake with " + result.intake.sources.length + " source record(s).");
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
