import { describe, expect, it } from "vitest";
import {
  extractSchemaPropertyNames,
  searchGatewayToolsBm25,
  tokenizeToolText,
  type IndexableGatewayTool,
} from "../services/mcp-gateway/tool-bm25-index.js";

const make = (name: string, description: string, properties: Record<string, unknown> = {}): IndexableGatewayTool => ({
  name, description, inputSchema: { type: "object", properties },
});
const corpus: IndexableGatewayTool[] = [
  make("github__create_issue", "Create a GitHub issue with title body and labels"),
  make("github__list_pull_requests", "List open pull requests and review state"),
  make("github__merge_pull_request", "Merge an approved pull request"),
  make("slack__send_message", "Send a message to a Slack channel"),
  make("slack__list_channels", "List Slack channels in the workspace"),
  make("gmail__send_email", "Send an email message"),
  make("gmail__search_mail", "Search mail by sender subject or label"),
  make("notion__create_page", "Create a Notion page in a database"),
  make("notion__query_database", "Query Notion database rows"),
  make("jira__create_issue", "Create a Jira issue in a project"),
  make("jira__transition_issue", "Transition a Jira issue status"),
  make("linear__create_issue", "Create a Linear issue for product engineering"),
  make("stripe__create_refund", "Create a refund for a payment intent or charge", { paymentId: { type: "string" }, amount: { type: "number" } }),
  make("stripe__get_payment", "Retrieve payment intent details"),
  make("stripe__list_customers", "List customers in a Stripe account"),
  make("calendar__create_event", "Create a calendar event with attendees"),
  make("calendar__list_events", "List events within a time window"),
  make("drive__upload_file", "Upload a file to a Google Drive folder"),
  make("drive__search_files", "Search files by name mime type or folder"),
  make("sheets__append_rows", "Append rows to a spreadsheet"),
  make("sheets__read_range", "Read values from a spreadsheet range"),
  make("salesforce__update_record", "Update a Salesforce CRM record"),
  make("hubspot__create_contact", "Create a HubSpot contact"),
  make("zendesk__create_ticket", "Create a customer support ticket"),
  make("zendesk__search_tickets", "Search support tickets by status and requester"),
  make("s3__put_object", "Store an object in an S3 bucket"),
  make("kubernetes__scale_deployment", "Scale Kubernetes deployment replicas"),
  make("postgres__run_query", "Run a read-only SQL query"),
];
const names = (rows: Array<{ tool: IndexableGatewayTool }>) => rows.map((row) => row.tool.name);

describe("tokenizeToolText", () => {
  it("splits camelCase, snake_case, kebab-case, separators, and preserves Korean runs", () => {
    expect(tokenizeToolText("getHTTPResponse__user-id/orders.lineItems 환불처리 camelCase"))
      .toEqual(["get", "http", "response", "user", "id", "orders", "line", "items", "환불처리", "camel", "case"]);
    expect(tokenizeToolText("snake_case kebab-case dot.path slash/path white space"))
      .toEqual(["snake", "case", "kebab", "case", "dot", "path", "slash", "path", "white", "space"]);
  });
});

describe("extractSchemaPropertyNames", () => {
  it("extracts top-level and one nested level of property keys plus description hints", () => {
    const schema = {
      type: "object",
      description: "CRM update input",
      properties: {
        customerEmail: { type: "string", description: "contact hint" },
        filter: {
          type: "object",
          properties: { createdAfter: { type: "string", description: "ISO creation date" } },
        },
      },
    };
    const extracted = extractSchemaPropertyNames(schema);
    expect(extracted).toEqual(expect.arrayContaining(["CRM update input", "customerEmail", "contact hint", "filter", "createdAfter", "ISO creation date"]));
  });
});

describe("searchGatewayToolsBm25", () => {
  it("ranks relevant tools by BM25 over a realistic 25+ tool corpus", () => {
    expect(corpus.length).toBeGreaterThanOrEqual(25);
    const results = searchGatewayToolsBm25(corpus, "refund payment");
    expect(names(results)[0]).toBe("stripe__create_refund");
    expect(names(results)).toContain("stripe__get_payment");
    expect(names(results)).not.toContain("slack__send_message");
    expect(results[0]!.score).toBeGreaterThan(0);
  });

  it("uses schema property names for matching without requiring them in the description", () => {
    const schemaTool = make("crm__update_record", "Update the selected CRM entity", {
      customerEmail: { type: "string", description: "contact hint" },
      filter: { type: "object", properties: { createdAfter: { type: "string", description: "ISO date" } } },
    });
    const other = make("crm__delete_record", "Delete the selected CRM entity");
    expect(names(searchGatewayToolsBm25([other, schemaTool], "customer email"))[0]).toBe("crm__update_record");
    expect(names(searchGatewayToolsBm25([other, schemaTool], "created after"))[0]).toBe("crm__update_record");
  });

  it("boosts exact tool-name matches ahead of prefix-only matches", () => {
    const exact = make("alpha__report", "same summary text");
    const prefixed = make("alpha__report_export", "same summary text");
    const results = searchGatewayToolsBm25([prefixed, exact], "alpha__report");
    expect(results[0]!.tool).toBe(exact);
    expect(results[0]!.score).toBeGreaterThan(results[1]!.score + 3);
  });

  it("boosts prefix and token-in-name matches for high-precision lookup", () => {
    const prefixed = make("alpha__report_export", "same summary text");
    const other = make("beta__export", "same summary text");
    expect(names(searchGatewayToolsBm25([other, prefixed], "alpha__rep"))[0]).toBe("alpha__report_export");
    const named = make("zeta__summarize_document", "same summary text");
    const unnamed = make("omega__other", "same summary text");
    expect(names(searchGatewayToolsBm25([unnamed, named], "summarize"))[0]).toBe("zeta__summarize_document");
  });

  it("preserves full original inputSchema, description, and _meta objects", () => {
    const deepFreeze = <T,>(value: T): T => {
      if (typeof value !== "object" || value === null) return value;
      for (const child of Object.values(value)) deepFreeze(child);
      return Object.freeze(value);
    };
    const longDescription = `Full untruncated refund description ${"with operational detail ".repeat(40)}`.trim();
    const schema = { type: "object", properties: { paymentId: { type: "string", description: "payment identifier" } } };
    const meta = { upstream: { version: 7 }, tags: ["finance", "refund"] };
    const original = deepFreeze({ name: "billing__refund", description: longDescription, inputSchema: schema, _meta: meta });
    const [hit] = searchGatewayToolsBm25([original], "billing__refund");
    expect(hit!.tool).toBe(original);
    expect(hit!.tool.description).toBe(longDescription);
    expect(hit!.tool.inputSchema).toBe(schema);
    expect(hit!.tool._meta).toBe(meta);
  });

  it("breaks equal scores deterministically by lexicographical tool name", () => {
    const zeta = make("zeta_tool", "database reindex utility");
    const alpha = make("alpha_tool", "database reindex utility");
    expect(names(searchGatewayToolsBm25([zeta, alpha], "reindex")).slice(0, 2)).toEqual(["alpha_tool", "zeta_tool"]);
  });

  it("returns a deterministic zero-score slice for empty or whitespace queries", () => {
    const expected = corpus.map((tool) => tool.name).sort().slice(0, 3);
    const results = searchGatewayToolsBm25(corpus, "   \n\t", { limit: 3 });
    expect(names(results)).toEqual(expected);
    expect(results.every((row) => row.score === 0)).toBe(true);
  });

  it("handles very long queries and Korean text without throwing", () => {
    const longQuery = `${Array.from({ length: 160 }, (_, index) => `noise${index}`).join(" ")} refund`;
    expect(names(searchGatewayToolsBm25(corpus, longQuery))).toContain("stripe__create_refund");
    const korean = [make("shop__refund", "환불 처리 도구"), make("shop__order", "주문 조회 도구")];
    expect(names(searchGatewayToolsBm25(korean, "환불"))[0]).toBe("shop__refund");
  });

  it("clamps limit to the inclusive 1..25 range", () => {
    expect(searchGatewayToolsBm25(corpus, " ", { limit: 0 })).toHaveLength(1);
    expect(searchGatewayToolsBm25(corpus, " ", { limit: 3.9 })).toHaveLength(3);
    expect(searchGatewayToolsBm25(corpus, " ", { limit: 99 })).toHaveLength(25);
  });
});
