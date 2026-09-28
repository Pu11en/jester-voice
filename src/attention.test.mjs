import assert from "node:assert/strict";
import test from "node:test";
import { Attention, FOLLOW_UP_MS } from "./attention.mjs";

test("only a direct Jester address wakes, with a strict 60-second follow-up boundary", () => {
  let now = 0;
  const attention = new Attention(() => now);
  for (const text of ["Room talk", "Zoro, fix it", "I mentioned Jester yesterday", "Jesterish", "Hey Alex, ask Jester"]) {
    assert.equal(attention.accept(text), false, text);
  }
  assert.equal(attention.accept("Hey, Jester! Can you help?"), true);
  now = FOLLOW_UP_MS - 1;
  assert.equal(attention.classify("What about tomorrow?"), "conversation");
  now += 1;
  assert.equal(attention.accept("What about tomorrow?"), false);
  assert.equal(attention.accept("Zoro, fix it"), false);
  assert.equal(attention.accept("Jester"), true);
  assert.equal(attention.accept("Zoro, fix it"), true);
});

test("explicit side talk never refreshes attention, and clear endings re-arm the name gate", () => {
  let now = 0;
  const attention = new Attention(() => now);
  attention.accept("Jester");
  now = 50_000;
  for (const text of ["Hey Alex, pass the salt", "Guys, dinner is ready", "I'm talking to Alex", "That wasn't for you"]) {
    assert.equal(attention.accept(text), false, text);
  }
  now = FOLLOW_UP_MS;
  assert.equal(attention.engaged, false);
  for (const text of ["That's all", "Okay, that's all for now, thanks", "Thanks, Jester!", "Jester, goodbye", "Never mind", "We're done"]) {
    attention.accept("Jester");
    assert.equal(attention.accept(text), false, text);
    assert.equal(attention.engaged, false, text);
  }
  attention.accept("Jester");
  assert.equal(attention.accept("Thanks, can you explain the second part?"), true);
  assert.equal(attention.accept("What does goodbye mean?"), true);
});
