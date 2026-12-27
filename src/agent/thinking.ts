/**
 * Telling the model's thinking from its answer. DeepSeek returns the two apart, but now and then writes the thinking
 * into the answer itself, with nothing marking where one ends and the other begins (DESIGN.md §4).
 */

/**
 * Marks of someone working out what to say rather than saying it. Any one of them turns up in a normal reply ("let me
 * check, two minutes"), so it takes two different ones.
 */
const MARKS = [
  // what it is about to do
  /\b(?:let me|I should|I need to|I could|I'll) (?:just |quickly )?(?:recall|think|check|verify|search|be (?:accurate|careful|precise)|answer|say|mention|write|reply|respond|keep)\b/i,
  // hesitating
  /\bhmm+\b/i,
  /(?:^|[.?!…—\n])\s*(?:actually|wait|no wait)\b/i,
  /(?:^|[。？！\n])\s*(?:等等|不对|让我(?:想想|回忆|查|确认|再)|我(?:应该|需要)先?(?:查|搜|回答|确认))/,
  /\b(?:I'm not (?:sure|confident|certain)|given (?:the )?uncertainty|maybe (?:he|she|they|it's)|I recall)\b/i,
  // instructions to itself about the reply
  /\b(?:now write|write (?:a |the )?(?:concise|short|final)|keep it (?:short|concise|brief)|(?:concise|final) (?:answer|reply))\b/i,
  // the user in the third person
  /\b(?:he|she|they|the user) (?:says?|said|means?|meant|asks?|asked|wants?|probably)\b/i,
  /(?:我猜|可能|也许|应该)[他她]|[他她](?:说的|指的|问的|这句|是想|是在问)|用户(?:说|问|指|想|的意思)/,
];

/** Whether a step's words are the model thinking aloud, wholly or in part. */
export function readsAsThinking(text: string): boolean {
  return MARKS.filter(m => m.test(text)).length >= 2;
}
