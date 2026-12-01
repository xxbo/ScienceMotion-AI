import assert from "node:assert/strict";
import test from "node:test";
import { matchesDeliveryFrameRate } from "./creative-delivery-media";

test("delivery accepts exact cadence and average rate quantized to a container tick", () => {
  assert.ok(matchesDeliveryFrameRate(24, 84, { avg_frame_rate: "24/1", time_base: "1/90000", duration: "3.500000" }));
  // 31 frames at 23 fps span 121304.35 ticks but the integer duration is 121304.
  const crop = { avg_frame_rate: "348750/15163", time_base: "1/90000", duration: "1.347822" };
  assert.ok(matchesDeliveryFrameRate(23, 31, crop));
  assert.ok(matchesDeliveryFrameRate(23, 52, { avg_frame_rate: "780000/33913", time_base: "1/90000", duration: "2.260867" }));
  assert.equal(matchesDeliveryFrameRate(24, 31, crop), false);
});

test("delivery does not excuse wrong rates with missing, coarse or inconsistent timing", () => {
  const crop = { avg_frame_rate: "348750/15163", time_base: "1/90000", duration: "1.347822" };
  assert.equal(matchesDeliveryFrameRate(23, 31, { ...crop, time_base: undefined }), false);
  assert.equal(matchesDeliveryFrameRate(23, 31, { ...crop, time_base: "1/1000000" }), false);
  assert.equal(matchesDeliveryFrameRate(23, 31, { ...crop, duration: "1.347700" }), false);
  assert.equal(matchesDeliveryFrameRate(23, 31, { ...crop, avg_frame_rate: "24/1", time_base: "1/1", duration: "1.291667" }), false);
  assert.equal(matchesDeliveryFrameRate(23, 31, { ...crop, avg_frame_rate: "23/1/1" }), false);
});
