// Marinara Extender
// Copyright (C) 2026 TC Lowe
// Licensed under AGPL-3.0-only. See LICENSE.

// The invented examples our prompts teach with, and the guard that stops them
// being saved as memories (MarinaraExtender-uwyf).
//
// A model with little to extract returns the example instead. When the examples
// were drawn from real chats, the result could not be told from a real memory:
// nine of them were stored as facts, some word for word.
//
// So every example is impossible, and is recognisable by two or more words that do
// not occur together in real conversation. A new memory containing all the words
// of any one entry is refused, EVEN IF the chat contains them too: prompts get
// pasted into chats, which is how earlier examples came to look corroborated.
//
// prompt-examples.test.ts reads every built prompt and fails on an example that
// has no entry here. Beat motivations have their own ledger (sentiment/bait.json).

const EXAMPLE_MARKERS: RegExp[][] = [
  // ambient.ts
  [/\bvat\b/i, /\bceres\b/i],
  [/\blighthouse/i, /\b(neptune|saturn)\b/i],
  [/\bzeppelin/i, /\b(retire|repaint|chapter)/i],
  [/\bglacier/i, /\btam(e|ed|ing)\b/i],
  [/\bquillon\b/i, /\b(walrus|parrot|birthday)\b/i],
  [/\bhum(s|med|ming)?\b/i, /\bvolcano/i],
  [/\blamplighter/i, /\bneptune\b/i],
  [/\bottoline\b/i, /\bwalrus/i],
  [/\bcomet/i, /\bregatta/i],
  [/\bbrannoc\b/i, /\b(6th|sixth)\b/i],
  [/\bdunstan\b/i, /\bneptune\b/i],
  [/\bharbou?rmaster/i, /\b(comet|regatta)/i],
  [/\bcaves?\b/i, /\bjupiter\b/i],
  [/\bspelunk/i, /\bjupiter\b/i],
  // digest.ts
  [/\bwalrus/i, /\bopera\b/i],
  [/\bopera\b/i, /\bsecond act\b/i],
];

export function echoesPromptExample(text: string | undefined): boolean {
  return !!text && EXAMPLE_MARKERS.some((words) => words.every((w) => w.test(text)));
}

/** Fields are tested separately, so words far apart in a long entry do not combine. */
export function refuseExampleEcho(summary: string, content: string | undefined, where: string): boolean {
  if (!echoesPromptExample(summary) && !echoesPromptExample(content)) return false;
  console.warn(`[ME:example-echo] refused (${where}) — this is one of our own prompt examples: "${summary.slice(0, 80)}"`);
  return true;
}
