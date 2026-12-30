import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

import { EndpointsList } from "../viewer/EndpointsList";
import { endpointsOf, toYaml } from "../viewer/spec-utils";
import { PETSTORE_SPEC } from "./harness";

const endpoints = endpointsOf(PETSTORE_SPEC);

describe("EndpointsList", () => {
  it("groups endpoints by tag with method badges", async () => {
    render(<EndpointsList endpoints={endpoints} />);
    const pets = screen.getByRole("button", { name: /pets/ });
    expect(within(pets).getByText("2")).toBeInTheDocument();
    expect(screen.getByText("GET")).toBeInTheDocument();
    expect(screen.getByText("POST")).toBeInTheDocument();
    expect(screen.getByText("DELETE")).toBeInTheDocument();
    expect(screen.getByText("deprecated")).toBeInTheDocument();
    await userEvent.click(pets);
    expect(pets).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("/pets")).not.toBeInTheDocument();
    expect(screen.getByText("/store/order")).toBeInTheDocument();
  });

  it("lists endpoints flat when grouping is off", () => {
    render(<EndpointsList endpoints={endpoints} groupByTag={false} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });
});

describe("spec utils", () => {
  it("reads operations of paths, ignoring non-operations", () => {
    expect(endpointsOf({ paths: { "/a": { parameters: [], get: { summary: "x" } } } })).toEqual([
      { path: "/a", method: "GET", summary: "x", description: undefined, operation_id: undefined, tags: [], deprecated: false },
    ]);
    expect(endpointsOf(null)).toEqual([]);
  });

  it("writes YAML that loads back to the same document", () => {
    const doc = {
      "plain": 1,
      "a key: with # odd chars": "value: with # hash",
      "multi": "line one\nline \"two\"\n  indented 'three'",
      "nothing": null,
      "yes": true,
      "no": false,
      "text-true": "true",
      "numeric-string": "123",
      "empty-list": [],
      "empty-map": {},
      "nested": [[1, 2], [], [[3]], ["a", { "k: v": [] }]],
      "objects": [{ "a": 1, "b": [{ "c": null }] }, { "d": {} }, "tail"],
      "deep": { "x": { "y": [{ "z": [1, [2, { "w": "end" }]] }] } },
      "unicode": "café ✓",
    };
    expect(load(toYaml(doc))).toEqual(doc);
    expect(load(toYaml(PETSTORE_SPEC))).toEqual(PETSTORE_SPEC);
  });
});
