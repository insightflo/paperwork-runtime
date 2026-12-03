// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanyLanguageProvider } from "../lib/companyLanguage";
import {
  ApprovalComments,
  resolveApprovalCommentAuthorName,
  type ApprovalCommentWithAuthor,
} from "./ApprovalComments";

vi.mock("../lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: ReactNode }) => <a href={to} {...props}>{children}</a>,
}));
vi.mock("../context/ThemeContext", () => ({ useTheme: () => ({ theme: "light" }) }));

const baseComment: ApprovalCommentWithAuthor = {
  id: "comment-1",
  companyId: "company-1",
  approvalId: "approval-1",
  authorAgentId: null,
  authorUserId: "user-1",
  body: "Looks good",
  createdAt: new Date("2026-12-01T00:00:00Z"),
  updatedAt: new Date("2026-12-01T00:00:00Z"),
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function renderComments(
  comments: ApprovalCommentWithAuthor[],
  options: { agentNameById?: Map<string, string>; userNameById?: ReadonlyMap<string, string> } = {},
) {
  await act(async () =>
    root.render(
      <MemoryRouter>
        <CompanyLanguageProvider language="en">
          <ApprovalComments
            comments={comments}
            agentNameById={options.agentNameById ?? new Map()}
            userNameById={options.userNameById}
            commentBody=""
            setCommentBody={vi.fn()}
            isPending={false}
            onPost={vi.fn()}
          />
        </CompanyLanguageProvider>
      </MemoryRouter>,
    ),
  );
}

describe("ApprovalComments author attribution", () => {
  it("renders authorName, falls back to authorUserName, then userNameById, and defaults to Board", async () => {
    const userNameById = new Map([
      ["user-3", "Charlie Park"],
      ["local-board", "Should Not Override"],
    ]);
    await renderComments(
      [
        { ...baseComment, id: "c1", authorName: "  Alice Kim  " },
        { ...baseComment, id: "c2", authorName: "   ", authorUserName: "Bob Lee" },
        { ...baseComment, id: "c3", authorUserId: "user-3" },
        { ...baseComment, id: "c4", authorUserId: "local-board", authorName: null },
        { ...baseComment, id: "c5", authorUserId: "user-unmapped", authorName: "  ", authorUserName: "" },
      ],
      { userNameById },
    );

    const renderedNames = Array.from(host.querySelectorAll("span.truncate")).map((el) => el.textContent);
    expect(renderedNames).toEqual(["Alice Kim", "Bob Lee", "Charlie Park", "Board", "Board"]);
    expect(host.textContent).not.toContain("Should Not Override");
    expect(resolveApprovalCommentAuthorName({ ...baseComment, authorUserId: null, authorName: "   " })).toBe("Board");
  });

  it("renders agent link with agentNameById or 8-char prefix when authorAgentId is set", async () => {
    const agentNameById = new Map([["agent-11112222", "Reviewer Bot"]]);
    await renderComments(
      [
        { ...baseComment, id: "c-agent-named", authorUserId: null, authorAgentId: "agent-11112222" },
        { ...baseComment, id: "c-agent-fallback", authorUserId: null, authorAgentId: "agent-99990000" },
      ],
      { agentNameById },
    );

    const namedLink = host.querySelector('a[href="/agents/agent-11112222"]');
    const fallbackLink = host.querySelector('a[href="/agents/agent-99990000"]');
    expect(namedLink?.textContent).toContain("Reviewer Bot");
    expect(fallbackLink?.textContent).toContain("agent-99");
  });
});
