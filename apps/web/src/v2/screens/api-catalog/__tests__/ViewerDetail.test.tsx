import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { SpecViewer } from "../viewer/SpecViewer";
import { buildSchema, MAX_SCHEMA_DEPTH, operationDetail } from "../viewer/schema-utils";
import { DETAIL_SPEC } from "./harness";

async function openEndpoint() {
  render(<SpecViewer spec={DETAIL_SPEC} version="1.0.0" />);
  const toggle = screen.getByRole("button", { name: "PUT /nodes/{id}" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(toggle);
  return toggle;
}

describe("endpoint details", () => {
  it("expands and collapses an endpoint with the keyboard", async () => {
    render(<SpecViewer spec={DETAIL_SPEC} version="1.0.0" />);
    const toggle = screen.getByRole("button", { name: "PUT /nodes/{id}" });
    expect(screen.queryByRole("region", { name: "Parameters" })).not.toBeInTheDocument();
    toggle.focus();
    await userEvent.keyboard("{Enter}");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)).not.toHaveAttribute("hidden");
    expect(screen.getByRole("region", { name: "Parameters" })).toBeInTheDocument();
    await userEvent.keyboard(" ");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: "Parameters" })).not.toBeInTheDocument();
  });

  it("shows the operation id, parameters (path-level and referenced included), body and responses", async () => {
    await openEndpoint();
    expect(screen.getByText("operationId: updateNode")).toBeInTheDocument();
    await screen.findByText("Node id");
    const params = within(screen.getByRole("region", { name: "Parameters" }));
    const idRow = params.getByRole("row", { name: /id path yes string/ });
    expect(within(idRow).getByText("Node id")).toBeInTheDocument();
    const dryRow = params.getByRole("row", { name: /dry query no boolean/ });
    expect(within(dryRow).getByText("Only validate")).toBeInTheDocument();

    const body = within(screen.getByRole("region", { name: "Request body" }));
    expect(body.getByText("The new node")).toBeInTheDocument();
    expect(body.getByText("application/json")).toBeInTheDocument();
    expect(body.getByText("name")).toBeInTheDocument();
    expect(body.getByText("Display name")).toBeInTheDocument();
    expect(body.getByText("enum: leaf | branch")).toBeInTheDocument();
    expect(body.getAllByText("required").length).toBeGreaterThan(1);

    const responses = within(screen.getByRole("region", { name: "Responses" }));
    expect(responses.getByText("200")).toBeInTheDocument();
    expect(responses.getByText("The node")).toBeInTheDocument();
    expect(responses.getByText("404")).toBeInTheDocument();
    expect(responses.getByText("No such node")).toBeInTheDocument();
  });

  it("lists the named schemas and expands one", async () => {
    render(<SpecViewer spec={DETAIL_SPEC} version="1.0.0" />);
    const schemas = within(screen.getByRole("region", { name: "Schemas" }));
    const toggle = schemas.getByRole("button", { name: "Node" });
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    await schemas.findByText("Display name");
    expect(schemas.getByText("children")).toBeInTheDocument();
    expect(schemas.getByText(/array<Node/)).toBeInTheDocument();
  });

  it("stops a circular $ref instead of recursing", async () => {
    await openEndpoint();
    const body = within(screen.getByRole("region", { name: "Request body" }));
    expect(body.getAllByText(/\[circular\]/).length).toBeGreaterThan(0);
    const tree = buildSchema({ $ref: "#/components/schemas/Node" }, DETAIL_SPEC);
    expect(tree.properties?.find((p) => p.name === "children")?.node.items?.circular).toBe(true);
  });

  it("stops past the depth limit", () => {
    let schema: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < MAX_SCHEMA_DEPTH + 4; i += 1) schema = { type: "object", properties: { next: schema } };
    let node = buildSchema(schema, {});
    let depth = 0;
    while (node.properties?.[0]) {
      node = node.properties[0].node;
      depth += 1;
    }
    expect(node.circular).toBe(true);
    expect(depth).toBeLessThanOrEqual(MAX_SCHEMA_DEPTH + 1);
  });

  it("renders descriptions as markdown under the strict policy: nothing executable, no raw HTML, no javascript: link", async () => {
    const spec = {
      ...DETAIL_SPEC,
      info: {
        title: "<b>t</b>",
        description: '**bold** <img src=x onerror="alert(1)"> <script>alert(2)</script> [bad](javascript:alert(3)) [ok](https://example.com) ![p](https://evil.example/p.png)',
        version: "1",
      },
    };
    const { container } = render(<SpecViewer spec={spec} version="1" />);
    await userEvent.click(screen.getByRole("button", { name: "PUT /nodes/{id}" }));
    await waitFor(() => expect(container.querySelector("strong")).toHaveTextContent("bold"));
    await screen.findByText("Node id");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(container.querySelector("[onerror]")).toBeNull();
    const hrefs = Array.from(container.querySelectorAll("a")).map((a) => a.getAttribute("href"));
    expect(hrefs.some((href) => /^\s*javascript:/i.test(href ?? ""))).toBe(false);
    expect(hrefs).toContain("https://example.com");
    expect(screen.getByText(/Replaces/)).toBeInTheDocument();
  });

  it("reads Swagger 2.0 body parameters and response schemas", () => {
    const spec = {
      swagger: "2.0",
      consumes: ["application/xml"],
      paths: {
        "/p": {
          post: {
            parameters: [{ name: "b", in: "body", required: true, schema: { $ref: "#/definitions/P" } }, { name: "q", in: "query", type: "array", items: { type: "string" } }],
            responses: { "201": { description: "ok", schema: { $ref: "#/definitions/P" } } },
          },
        },
      },
      definitions: { P: { type: "object", properties: { id: { type: "integer" } } } },
    };
    const detail = operationDetail(spec, "/p", "POST");
    expect(detail.requestBody?.bodies[0]?.contentType).toBe("application/xml");
    expect(detail.parameters).toEqual([{ name: "q", in: "query", required: false, type: "array<string>", description: undefined }]);
    expect(detail.responses[0]?.bodies[0]?.schema?.properties?.[0]?.name).toBe("id");
  });
});
