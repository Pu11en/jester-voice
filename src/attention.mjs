export const FOLLOW_UP_MS = 60_000;

const ADDRESS = /^(?:(?:hey|hi|hello|okay|ok|yo)\s*[,!.]?\s+)?jester\b[\s,!.:;-]*/i;
const ENDING = /^(?:(?:okay|ok|thanks|thank you)[,\s]+)*(?:that['’]?s all(?: for now)?|we['’]?re done|goodbye|bye(?: for now)?|never mind|nevermind|stop talking)(?:[,\s]+(?:thanks|thank you|jester))*[.!?]*$/i;
const THANKS = /^(?:thanks|thank you)(?:[,\s]+jester)?[.!?]*$/i;
const LEAVE = /^(?:leave|disconnect)[.!?]*$/i;
// Explicit side addresses are ignored even during a follow-up window. A bare
// session tag remains eligible while engaged, for the later EBI routing slice.
const SIDE_TALK = /^(?:(?:hey|hi|hello|yo)\s+[^\s,!?]+|(?:everyone|everybody|guys|folks)\b|(?:i(?:['’]m| am)\s+talking\s+to|(?:this|that)\s+was(?:n['’]t| not)\s+for\s+you)\b)/i;

/** Local owner-only gate. Transcription happens independently of this state. */
export class Attention {
  constructor(now) {
    this.now = now;
    this.reset();
  }

  reset() { this.until = null; }

  get engaged() { return this.until !== null && this.now() < this.until; }

  classify(text) {
    const trimmed = text.trim();
    const addressed = ADDRESS.test(trimmed);
    const body = addressed ? trimmed.replace(ADDRESS, "").trim() : trimmed;
    if (!addressed && (!this.engaged || SIDE_TALK.test(body))) return "ambient";
    if (ENDING.test(body) || THANKS.test(body)) return "ending";
    if (addressed && LEAVE.test(body)) return "control";
    return "conversation";
  }

  accept(text) {
    const kind = this.classify(text);
    if (kind === "ending" || kind === "control") this.reset();
    if (kind !== "conversation") return false;
    this.refresh();
    return true;
  }

  refresh() { this.until = this.now() + FOLLOW_UP_MS; }
}
