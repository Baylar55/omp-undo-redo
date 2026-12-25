import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { gitFailedMessage } from "../src/host/messages.js";
import { TROUBLESHOOTING_URL } from "../src/shared-texts.js";

// publish.yml requires the release tag to be `v` + this version, so a bump that
// forgets the link fails here instead of shipping another version's steps.
it("links the troubleshooting guide of the version in package.json", () => {
  const { version } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  expect(TROUBLESHOOTING_URL).toBe(
    `https://github.com/Baylar55/omp-undo-redo/blob/v${version}/docs/troubleshooting.md`,
  );
});

const guide = readFileSync(new URL("../docs/troubleshooting.md", import.meta.url), "utf8");
// GitHub's anchors: lowercase, punctuation dropped, spaces to hyphens.
const anchors = [...guide.matchAll(/^## (.+)$/gm)].map(([, heading]) =>
  heading
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s/g, "-"),
);
const linkedAnchors = (text: string) =>
  [...text.matchAll(/troubleshooting\.md#([\w-]+)/g)].map(([, anchor]) => anchor);

// A released tag's guide cannot be corrected: a heading renamed without its
// link would leave that version's link broken for good.
it("links only to headings the guide has", () => {
  // Between them these two messages carry every link.
  const messages = [
    gitFailedMessage("undo", { status: "git_failed", failure: "linked", linkedFiles: ["a.txt"] }),
    gitFailedMessage("undo", {
      status: "git_failed",
      failure: "interrupted",
      storeDir: "store",
      sourceHash: "a",
      targetHash: "b",
    }),
  ].join("\n");
  const linked = linkedAnchors(messages);
  expect(linked).toHaveLength(3);
  expect(anchors).toEqual(expect.arrayContaining(linked));
});

it.each(["CHANGELOG.md", "SECURITY.md", "README.md", "docs/architecture.md"])(
  "%s links only to headings the guide has",
  (file) => {
    const linked = linkedAnchors(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
    expect(linked).not.toHaveLength(0);
    expect(anchors).toEqual(expect.arrayContaining(linked));
  },
);
