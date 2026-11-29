import { describe, expect, it } from "vitest";
import { stripHtmlToCompactText } from "../services/html-tag-stripper.js";

describe("stripHtmlToCompactText", () => {
  it("passes plain text through unchanged", () => {
    expect(stripHtmlToCompactText("plain text")).toEqual({
      text: "plain text",
      blocksRemoved: 0,
      tagsRemoved: 0,
      charsSaved: 0,
    });
  });

  it("normalizes CRLF line endings", () => {
    expect(stripHtmlToCompactText("alpha\r\nbeta").text).toBe("alpha\nbeta");
  });

  it("drops script, style, svg, and HTML comment blocks by default", () => {
    const html = "<script>alert(1)</script><style>.a{color:red}</style><svg><path /></svg><!-- hidden --><p>Hello</p>";
    const result = stripHtmlToCompactText(html);

    expect(result.text).toBe("Hello");
    expect(result.blocksRemoved).toBe(4);
    expect(result.tagsRemoved).toBe(2);
    expect(result.charsSaved).toBe(html.length - "Hello".length);
  });

  it("preserves block-level element boundaries as newlines", () => {
    const html = "<p>Alpha</p><p>Be<br>ta</p><ul><li>One</li><li>Two</li></ul>";

    expect(stripHtmlToCompactText(html).text).toBe("Alpha\nBe\nta\nOne\nTwo");
  });

  it("decodes common HTML entities", () => {
    const html = "<p>Fish &amp; Chips &lt;tag&gt; &quot;quoted&quot; &#39;apos&apos;&nbsp;end</p>";

    expect(stripHtmlToCompactText(html).text).toBe("Fish & Chips <tag> \"quoted\" 'apos' end");
  });

  it("keeps script and style contents as text when dropNonContentBlocks is false", () => {
    const html = "<script>alert(1)</script><style>.x{}</style><p>Hello</p>";
    const result = stripHtmlToCompactText(html, { dropNonContentBlocks: false });

    expect(result.text).toBe("alert(1).x{}Hello");
    expect(result.blocksRemoved).toBe(0);
  });

  it("leaves whitespace untouched when collapseWhitespace is false", () => {
    const html = "<p>  Alpha  </p><br><p>Beta</p>";
    const result = stripHtmlToCompactText(html, { collapseWhitespace: false });

    expect(result.text).toBe("  Alpha  \n\nBeta\n");
    expect(result.tagsRemoved).toBe(5);
  });

  it("reports charsSaved, tagsRemoved, and blocksRemoved accurately", () => {
    const html = "<div>Hello <span>world</span></div><!--x-->";

    expect(stripHtmlToCompactText(html)).toEqual({
      text: "Hello world",
      blocksRemoved: 1,
      tagsRemoved: 4,
      charsSaved: 32,
    });
  });
});
