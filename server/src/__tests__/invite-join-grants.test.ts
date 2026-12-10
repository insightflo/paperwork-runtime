import { describe, expect, it } from "vitest";
import { agentJoinGrantsFromDefaults } from "../routes/access.js";

describe("agentJoinGrantsFromDefaults", () => {
  it("adds tasks:assign when invite defaults do not specify agent grants", () => {
    expect(agentJoinGrantsFromDefaults(null)).toEqual([
      {
        permissionKey: "tasks:assign",
        scope: null,
      },
    ]);
  });

  it("preserves invite agent grants and appends tasks:assign", () => {
    expect(
      agentJoinGrantsFromDefaults({
        agent: {
          grants: [
            {
              permissionKey: "agents:create",
              scope: null,
            },
          ],
        },
      }),
    ).toEqual([
      {
        permissionKey: "agents:create",
        scope: null,
      },
      {
        permissionKey: "tasks:assign",
        scope: null,
      },
    ]);
  });

  it("does not duplicate tasks:assign when invite defaults already include it", () => {
    const projectScope = {
      kind: "project" as const,
      projectId: "11111111-1111-4111-8111-111111111111",
    };
    expect(
      agentJoinGrantsFromDefaults({
        agent: {
          grants: [
            {
              permissionKey: "tasks:assign",
              scope: projectScope,
            },
          ],
        },
      }),
    ).toEqual([
      {
        permissionKey: "tasks:assign",
        scope: projectScope,
      },
    ]);
  });

  it("rejects malformed legacy scope objects fail-closed with 400", () => {
    let caught: unknown;
    try {
      agentJoinGrantsFromDefaults({
        agent: {
          grants: [{ permissionKey: "tasks:assign", scope: { projectId: "project-1" } }],
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ status: 400, message: "Invalid permission grant scope" });
  });
});
