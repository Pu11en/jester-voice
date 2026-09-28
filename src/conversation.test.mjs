import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Conversation, heardWords, mergeText } from "./conversation.mjs";

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

function setup({ answers = ["A reply."], brainAsk = null, presence = null, transcript = null } = {}) {
  const worker = new EventEmitter();
  worker.sent = [];
  worker.send = (message) => worker.sent.push(message);
  const brain = new EventEmitter();
  brain.asks = [];
  brain.context = [];
  brain.interrupts = 0;
  brain.ask = brainAsk || (async function* (text) {
    this.asks.push(text);
    const answer = answers.shift() || "Merged reply.";
    yield answer;
  });
  brain.interrupt = async () => { brain.interrupts += 1; };
  brain.injectContext = (text) => brain.context.push(text);
  const player = new EventEmitter();
  const voice = Object.assign(new EventEmitter(), {
    player,
    played: [],
    stopped: 0,
    play(id, stream) { this.played.push({ id, stream }); },
    stopNow() { this.stopped += 1; },
    playedMs() { return 600; },
    displayName(id) { return id === "guest" ? "Guest Name" : id; },
  });
  worker.dropQueuedAudio = (speaker, keep) => { worker.dropped = [speaker, keep]; };
  const events = (ev, payload = {}) => worker.emit("event", { ev, speaker: "owner", ...payload });
  return { worker, brain, voice, events, presence, transcript };
}

async function withConversation(options, fn) {
  const dir = await mkdtemp(join(tmpdir(), "jester-conversation-"));
  const parts = setup(options);
  const conversation = new Conversation({ ...parts, ownerId: "owner", logFile: join(dir, "turns.jsonl") });
  conversation.start();
  try { await fn({ ...parts, conversation, logPath: join(dir, "turns.jsonl") }); }
  finally { await conversation.close(); await rm(dir, { recursive: true, force: true }); }
}

test("speculative answer stays silent, is discarded on resumed speech, and merges into the next ask", async () => {
  await withConversation({ answers: ["Discard this.", "Use the merged thought."] }, async ({ events, brain, worker }) => {
    events("pause", { prob: 0.7, text: "Tell me about" });
    await tick();
    assert.equal(worker.sent.some((message) => message.op === "say"), false);
    events("speech_start");
    await tick();
    events("turn_end", { text: "Tell me about Luna please.", ms: { utterance: 900 } });
    await tick();
    assert.equal(brain.asks[0], "Tell me about");
    assert.equal(brain.asks[1], "Tell me about Luna please.");
    assert.deepEqual(worker.sent.filter((message) => message.op === "say").map((message) => message.text), ["Use the merged thought."]);
    assert.ok(brain.interrupts >= 1);
  });
});

test("accepted first sentence reaches Kokoro while Luna is still composing later speech", async () => {
  let releaseSecond;
  const secondReady = new Promise((resolve) => { releaseSecond = resolve; });
  let releaseThird;
  const thirdReady = new Promise((resolve) => { releaseThird = resolve; });
  await withConversation({ brainAsk: async function* (text) {
    this.asks.push(text);
    yield "First sentence.";
    await secondReady;
    yield "Second sentence.";
    await thirdReady;
    yield "Third sentence.";
  } }, async ({ events, worker, voice, brain, conversation }) => {
    events("pause", { prob: 0.8, text: "Question" });
    await tick();
    assert.deepEqual(worker.sent.filter((message) => message.op === "say"), []);

    events("turn_end", { text: "Question?" });
    await tick();
    const first = worker.sent.find((message) => message.op === "say");
    assert.equal(first.text, "First sentence.");
    assert.deepEqual(brain.asks, ["Question"]);
    assert.equal(voice.played.length, 1);

    worker.emit("event", { ev: "say_done", id: first.id });
    assert.equal(conversation.reply.streamEnded, false);
    releaseSecond();
    await tick();
    const says = worker.sent.filter((message) => message.op === "say");
    assert.deepEqual(says.map((message) => message.text), ["First sentence.", "Second sentence."]);
    assert.equal(voice.played.length, 1);
    releaseThird();
    await tick();
    assert.equal(worker.sent.filter((message) => message.op === "say").length, 2);
    assert.equal(conversation.reply.text, "First sentence. Second sentence.");
    worker.emit("event", { ev: "say_done", id: says[1].id });
    const third = worker.sent.filter((message) => message.op === "say")[2];
    assert.equal(third.text, "Third sentence.");
    worker.emit("event", { ev: "say_done", id: third.id });
    assert.equal(conversation.reply.streamEnded, true);
  });
});

test("barge-in discards sentences that arrive after the first streamed sentence", async () => {
  let releaseLater;
  const laterReady = new Promise((resolve) => { releaseLater = resolve; });
  await withConversation({ brainAsk: async function* () {
    yield "First sentence.";
    await laterReady;
    yield "Stale sentence.";
  } }, async ({ events, worker, voice }) => {
    events("turn_end", { text: "Question?" });
    await tick();
    const first = worker.sent.find((message) => message.op === "say");
    assert.equal(first.text, "First sentence.");
    events("speech_start");
    releaseLater();
    await tick();
    assert.equal(voice.stopped, 1);
    assert.ok(worker.sent.some((message) => message.op === "cancel" && message.id === first.id));
    assert.deepEqual(worker.sent.filter((message) => message.op === "say").map((message) => message.text), ["First sentence."]);
  });
});

test("barge-in stops audio, cancels Kokoro, interrupts Luna, and records only estimated heard words", async () => {
  await withConversation({ answers: ["One two three four five."] }, async ({ events, worker, voice, brain, conversation, logPath }) => {
    events("turn_end", { text: "Question?", ms: { utterance: 500 } });
    await tick();
    const say = worker.sent.find((message) => message.op === "say");
    worker.emit("event", { ev: "audio_out", id: say.id, pcm: Buffer.alloc(4).toString("base64") });
    events("speech_start");
    await tick();
    assert.equal(voice.stopped, 1);
    assert.ok(worker.sent.some((message) => message.op === "cancel" && message.id === say.id));
    assert.equal(brain.interrupts, 1);
    assert.deepEqual(brain.context, ["Jester said (heard): One"]);
    assert.equal(conversation.reply, null);
    assert.equal(heardWords("one two", 0), "");
  });
});

test("stall cue plays the cached clip and turn metrics are logged", async () => {
  await withConversation({ answers: ["A reply."] }, async ({ events, brain, voice, conversation, worker, logPath }) => {
    conversation.stallClip = Buffer.from([1, 2, 3, 4]);
    events("pause", { prob: 0.8, text: "Question" });
    brain.emit("thinking", { speaker: "owner" });
    assert.deepEqual(voice.played[0].stream, Buffer.from([1, 2, 3, 4]));
    events("turn_end", { text: "Question", ms: { utterance: 400 } });
    await tick();
    const say = worker.sent.find((message) => message.op === "say");
    worker.emit("event", { ev: "audio_out", id: say.id, pcm: Buffer.alloc(4).toString("base64") });
    worker.emit("event", { ev: "say_done", id: say.id });
    voice.player.emit("stateChange", { status: "playing" }, { status: "idle" });
    await tick();
    const row = JSON.parse((await readFile(logPath, "utf8")).trim());
    assert.equal(row.type, "turn");
    assert.equal(row.sttMs, null);
    assert.equal(row.utteranceMs, 400);
    assert.ok("ttsFirstChunkMs" in row.timings);
  });
});

test("text merge avoids repeating the overlap", () => {
  assert.equal(mergeText("Tell me about", "about Luna."), "Tell me about Luna.");
});

test("addressed owner leave command is consumed by presence instead of sent to Luna", async () => {
  let left = 0;
  await withConversation({ presence: { async handleOwnerTurn(text) { left++; return text === "Jester, leave"; } } }, async ({ events, brain }) => {
    events("turn_end", { text: "Jester, leave" });
    await tick();
    assert.equal(left, 1);
    assert.deepEqual(brain.asks, []);
  });
});

test("room transcript captures guest turns and only the heard part of Jester replies", async () => {
  const transcript = { rows: [], record(...row) { this.rows.push(row); } };
  await withConversation({ answers: ["One two three four five."], transcript }, async ({ events, worker }) => {
    worker.emit("event", { ev: "turn_end", speaker: "guest", text: "A guest question." });
    events("turn_end", { text: "Owner question?" });
    await tick();
    events("speech_start");
    await tick();
    assert.deepEqual(transcript.rows, [
      ["Guest Name", "A guest question."],
      ["owner", "Owner question?"],
      ["Jester", "One"],
    ]);
  });
});

test("voice disconnect drops stale input, resets worker speech state, and aborts the current reply", async () => {
  await withConversation({}, async ({ events, voice, worker, conversation }) => {
    events("turn_end", { text: "Question?" });
    await tick();
    assert.ok(conversation.reply);
    voice.emit("disconnect");
    assert.equal(conversation.reply, null);
    assert.deepEqual(worker.dropped, ["owner", 0]);
    assert.ok(worker.sent.some((message) => message.op === "reset" && message.speaker === "owner"));
  });
});
