import { describe, expect, it } from "vitest";
import { hostMatches } from "../web/host-list";
import type { HostView } from "../web/types";

const SEARCHED_FIELDS = ["name", "address", "username", "group"] as const;

function host(id: number, fields: Pick<HostView, (typeof SEARCHED_FIELDS)[number]>): HostView {
  return { id, port: 22, authType: "password", credentialId: null, hostKey: null, ...fields };
}

const HOSTS: HostView[] = [
  host(1, { name: "web-1", address: "10.0.0.5", username: "deploy", group: "Production" }),
  host(2, { name: "db", address: "db.internal", username: "postgres", group: "Production" }),
  host(3, { name: "Pi", address: "192.168.1.20", username: "pi", group: "" }),
];

function found(query: string): number[] {
  return HOSTS.filter((candidate) => hostMatches(candidate, query)).map((candidate) => candidate.id);
}

describe("host search", () => {
  it("matches everything when empty or blank", () => {
    const all = HOSTS.map((candidate) => candidate.id);
    expect(found("")).toEqual(all);
    expect(found("   ")).toEqual(all);
  });

  it.each(SEARCHED_FIELDS)("finds a host by part of its %s, ignoring case", (fieldName) => {
    for (const candidate of HOSTS) {
      const value = candidate[fieldName];
      if (value === "") continue;
      const part = value.slice(1, Math.max(2, value.length - 1));
      for (const query of [part.toLowerCase(), part.toUpperCase()]) {
        expect(found(query)).toContain(candidate.id);
      }
    }
  });

  it("needs every word to match", () => {
    const [first, second] = HOSTS;
    const both = `${first.name} ${first.group}`;
    expect(found(both)).toContain(first.id);
    expect(found(`${first.name} ${second.username}`)).toEqual([]);
  });

  it("doesn't match a word across two fields", () => {
    const [first] = HOSTS;
    expect(found(`${first.name}${first.address}`)).toEqual([]);
  });

  it("finds nothing for text no host has", () => {
    expect(found(`no-such-${HOSTS.map((candidate) => candidate.name).join("")}`)).toEqual([]);
  });
});
