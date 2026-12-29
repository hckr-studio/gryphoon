/**
 * Typography: property-based invariants of the optimized rules.
 *
 * The pattern catalog's literal anchors (a match can only exist when the
 * segment contains the anchor - that is what lets processTypo skip the
 * scan) and the hand-implemented space-before-last-short-word rule are
 * behavior-critical optimizations: a wrong anchor or a diverging
 * translation silently changes typography output. Both are machine-checked
 * here against the reference regexes, with seeded randomness so a failure
 * reproduces from its seed.
 *
 * The fuzz cases are tagged 'fuzz' and excluded from the regular unit run
 * (npm test); run them with npm run test:fuzz - they are deliberately slow.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bindLastShortWord, definePatterns } from "../src/Typography.js";

/** Deterministic PRNG (mulberry32) - a failing case reproduces from its seed. */
function rng(seed) {
  return function random() {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("typography anchors are necessary conditions", () => {
  // near-miss alphabet: the anchor characters in isolation, so a match
  // without the anchor is constructible if the annotation is wrong
  // (quote rules are excluded - they get their own bounded case and the
  // reference-alternation equivalence fuzz below)
  const POOL = [...".-(),<>=+-x \t05abTMtmEUR"];

  it("every anchored pattern only matches segments containing its anchor", { tags: ["fuzz"] }, () => {
    const patterns = definePatterns({ singleQuotes: ["\u2018", "\u2019"], doubleQuotes: ["\u201C", "\u201D"] });
    let checked = 0;
    for (const [rule, , anchor] of patterns) {
      if (typeof rule === "function" || anchor === undefined || anchor === '"' || anchor === "'") continue;

      const random = rng(rule.source.length * 7919);
      for (let i = 0; i < 100000; i++) {
        const len = 1 + Math.floor(random() * 30);
        let s = "";
        for (let j = 0; j < len; j++) {
          s += POOL[Math.floor(random() * POOL.length)];
        }
        if (s.search(rule) !== -1) {
          checked++;
          assert.ok(
            s.includes(anchor),
            `anchor ${JSON.stringify(anchor)} is not necessary: /${rule.source}/ matched ${JSON.stringify(s)}`,
          );
        }
      }
    }
    assert.ok(checked > 500, `the fuzz produced only ${checked} matches; the pool needs widening`);
  });

  it("the quote anchors are necessary (bounded strings: checked against the reference alternation below)", {
    tags: ["fuzz"],
  }, () => {
    const patterns = definePatterns({ singleQuotes: ["\u2018", "\u2019"], doubleQuotes: ["\u201C", "\u201D"] });
    const POOL = [..."ab \t\"'"];
    let checked = 0;
    for (const [rule, , anchor] of patterns) {
      if (anchor !== '"' && anchor !== "'") continue;

      const random = rng(rule.source.length * 7919);
      for (let i = 0; i < 30000; i++) {
        const len = 1 + Math.floor(random() * 6); // short: bounded backtracking
        let s = "";
        for (let j = 0; j < len; j++) {
          s += POOL[Math.floor(random() * POOL.length)];
        }
        if (s.search(rule) !== -1) {
          checked++;
          assert.ok(
            s.includes(anchor),
            `anchor ${JSON.stringify(anchor)} is not necessary: /${rule.source}/ matched ${JSON.stringify(s)}`,
          );
        }
      }
    }
    assert.ok(checked > 100, `the fuzz produced only ${checked} matches; the pool needs widening`);
  });
});

describe("bindLastShortWord matches the reference regex", () => {
  const REFERENCE = /(?<=.{50})\s+(?=[\x17-\x1F]*\S{1,6}[\x17-\x1F]*$)/gsu;

  const targeted = [
    "",
    " ",
    "a",
    "a".repeat(49) + " b",
    "a".repeat(50) + " b",
    "a".repeat(50) + " bcdefg",
    "a".repeat(50) + " bcdefgh",
    "a".repeat(50) + " bcdefghi",
    "a".repeat(50) + "\x17" + "bcdef" + "\x17",
    "a".repeat(50) + " " + "\x17".repeat(10),
    "a".repeat(50) + " a\x17b\x18c\x19d\x1ae",
    "a".repeat(50) + " a\x17b\x18c\x19d\x1ae\x1ff",
    " ".repeat(100) + " slovo",
    "x".repeat(49) + "  " + "abc",
    "x".repeat(50) + "  " + "abc",
    " ".repeat(49) + "\u00A0 slovo",
    "x".repeat(60) + "\u00A0" + " ab",
    "x".repeat(60) + " ab\n",
    "x".repeat(50) + "\t\tab",
    "x".repeat(55) + " \u2028 ab",
    "x".repeat(55) + " " + "\uFEFF" + "ab",
  ];

  it("targeted boundary cases", () => {
    for (const s of targeted) {
      assert.strictEqual(bindLastShortWord(s), s.replaceAll(REFERENCE, "\u00A0"), JSON.stringify(s));
    }
  });

  it("seeded fuzz, markers and JS whitespace included", { tags: ["fuzz"] }, () => {
    const POOL = [
      "a",
      "b",
      "ö",
      " ",
      "\t",
      "\n",
      "\u00A0",
      "\u2000",
      "\u2028",
      "\uFEFF",
      "\x17",
      "\x1a",
      "\x1f",
      "xxx",
      " ",
    ];
    const random = rng(0x5eed);
    for (let i = 0; i < 150000; i++) {
      const len = 1 + Math.floor(random() * 130);
      let s = "";
      for (let j = 0; j < len; j++) {
        s += POOL[Math.floor(random() * POOL.length)];
      }
      assert.strictEqual(bindLastShortWord(s), s.replaceAll(REFERENCE, "\u00A0"), JSON.stringify(s));
    }
  });
});

describe("the optimized quote spans match the reference alternation", () => {
  // The shipped quote rules replace the reference's lazy inner alternation
  // ((?:[^"]+|")+?) with a flat [\s\S]+? span: the alternation backtracks
  // in ~2^n steps on an unclosed quote (ReDoS - see typography.test.js),
  // the flat span scans linearly. This property machine-checks that the
  // two forms are behaviorally identical: same match positions, matched
  // text and captures. Strings stay short - the reference alternation
  // itself is the pathological one (see the bounded quote-anchor fuzz).
  const REFERENCE_DOUBLE = /(?<!"|\w)"(?![ "])((?:[^"]+|")+?)(?<![ "])"(?!["\p{Letter}])/gv;
  const REFERENCE_SINGLE = /(?<!'|\w)'(?![ '])((?:[^']+|')+?)(?<![ '])'(?!['\p{Letter}])/gv;

  /** Match list of a global regex on s: [index, matched, capture]. */
  function matches(rule, s) {
    const out = [];
    rule.lastIndex = 0;
    let m;
    while ((m = rule.exec(s)) !== null) {
      out.push([m.index, m[0], m[1]]);
      if (m[0] === "") break;
    }
    return JSON.stringify(out);
  }

  it("exhaustive short alphabet, both quote families", { tags: ["fuzz"] }, () => {
    const patterns = definePatterns({ singleQuotes: ["\u2018", "\u2019"], doubleQuotes: ["\u201C", "\u201D"] });
    const [doubleRule] = patterns.filter(([, , anchor]) => anchor === '"');
    const [singleRule] = patterns.filter(([, , anchor]) => anchor === "'");
    const pairs = [
      [doubleRule[0], REFERENCE_DOUBLE],
      [singleRule[0], REFERENCE_SINGLE],
    ];
    const POOL = [..."a \"'.\n"];
    let withMatch = 0;
    for (let len = 1; len <= 6; len++) {
      const n = POOL.length ** len;
      for (let code = 0; code < n; code++) {
        let c = code;
        let s = "";
        for (let i = 0; i < len; i++) {
          s = POOL[c % POOL.length] + s;
          c = Math.floor(c / POOL.length);
        }
        for (const [shipped, reference] of pairs) {
          const got = matches(shipped, s);
          if (got !== "[]") withMatch++;
          assert.strictEqual(got, matches(reference, s), JSON.stringify(s));
        }
      }
    }
    assert.ok(withMatch > 5000, `the enumeration produced only ${withMatch} matches; the pool needs widening`);
  });

  it("seeded fuzz, markers, emoji and locale quotes included", { tags: ["fuzz"] }, () => {
    const patterns = definePatterns({ singleQuotes: ["\u2018", "\u2019"], doubleQuotes: ["\u201C", "\u201D"] });
    const [doubleRule] = patterns.filter(([, , anchor]) => anchor === '"');
    const [singleRule] = patterns.filter(([, , anchor]) => anchor === "'");
    const pairs = [
      [doubleRule[0], REFERENCE_DOUBLE],
      [singleRule[0], REFERENCE_SINGLE],
    ];
    const POOL = [..."ab \"'.\n\u00F6\u201E\u201C\u2018\u2019\u201D\x17\u{1F600}"];
    const random = rng(0xc0ffee);
    let withMatch = 0;
    for (let i = 0; i < 100000; i++) {
      const len = 1 + Math.floor(random() * 8);
      let s = "";
      for (let j = 0; j < len; j++) {
        s += POOL[Math.floor(random() * POOL.length)];
      }
      for (const [shipped, reference] of pairs) {
        const got = matches(shipped, s);
        if (got !== "[]") withMatch++;
        assert.strictEqual(got, matches(reference, s), JSON.stringify(s));
      }
    }
    assert.ok(withMatch > 1000, `the fuzz produced only ${withMatch} matches; the pool needs widening`);
  });
});
