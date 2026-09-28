import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_REGISTRY_URL,
  PluginCatalogAsset,
  PluginCatalogDetail,
  PluginCatalogEntry,
  PluginCatalogPage,
  PluginCatalogVersion,
  PLUGIN_REGISTRY_ROUTE_PREFIX,
  PluginPublisher,
  PluginPublisherName,
  PluginPublishResult,
  PluginRegistryPath,
  PluginRegistryRefusal,
  PluginUnpublishResult,
  PluginYankResult,
} from "./plugins.js";

/**
 * The catalog shapes, held to the same bytes the Go service is held to.
 *
 * `packages/protocol/fixtures/registry-catalog.json` carries one worked example of every document
 * the registry answers with. `services/api/internal/registry/catalog_test.go` unmarshals it into
 * the Go structs with `DisallowUnknownFields` and re-marshals to catch a Go field the golden lacks;
 * this file parses the same documents through the zod types. Neither side describes the contract on
 * its own — two hand-written descriptions of one wire shape drift, and the drift is invisible until
 * a catalog row renders blank in the app.
 *
 * **The fixture is read, never pasted.** A copy inlined here would be a third description of the
 * contract, and the one nothing compares against the other two.
 */

const GOLDEN = new URL("../fixtures/registry-catalog.json", import.meta.url);

const golden = JSON.parse(await readFile(GOLDEN, "utf8")) as Record<string, unknown>;

/**
 * Every document in the file, and the schema that owns it.
 *
 * The keys are checked against the fixture's own below, so a golden document added for the Go side
 * cannot arrive here unparsed — which is the failure this table exists to make loud rather than
 * silent.
 */
const DOCUMENTS = {
  publisher: PluginPublisher,
  publishersMine: PluginPublisher.array(),
  catalogPage: PluginCatalogPage,
  minimalCatalogEntry: PluginCatalogEntry,
  catalogDetail: PluginCatalogDetail,
  catalogVersion: PluginCatalogVersion,
  minimalCatalogVersion: PluginCatalogVersion,
  published: PluginPublishResult,
  yanked: PluginYankResult,
  unpublished: PluginUnpublishResult,
  refusal: PluginRegistryRefusal,
} as const;

describe("the registry's catalog shapes", () => {
  it("covers every document the golden fixture carries", () => {
    // `$comment` is the file's own header — prose for a reader, not a document. Everything else is.
    const documented = Object.keys(golden)
      .filter((key) => key !== "$comment")
      .sort();
    expect(documented).toEqual(Object.keys(DOCUMENTS).sort());
  });

  for (const [name, schema] of Object.entries(DOCUMENTS)) {
    it(`parses \`${name}\` and keeps every key it carries`, () => {
      const document = golden[name];
      const parsed = schema.parse(document);
      /*
        Deep equality, not merely "it parsed". zod strips a key no field claims, so a parse that
        succeeded proves nothing about a golden key the types forgot — this is the TypeScript twin
        of the Go test's `DisallowUnknownFields`, and without it half the drift walks through.
      */
      expect(parsed).toEqual(document);
    });
  }

  it("takes the minimal documents with every optional key absent", () => {
    // The fixture is the authority on which fields are optional; this holds the fixture to that
    // claim, so `minimalCatalogEntry` cannot quietly grow a `description` and stop proving it.
    const entry = golden["minimalCatalogEntry"] as Record<string, unknown>;
    expect(Object.keys(entry).sort()).toEqual(["displayName", "id", "latest", "publisher"]);
    const version = golden["minimalCatalogVersion"] as Record<string, unknown>;
    expect(Object.keys(version).sort()).toEqual([
      "assets",
      "id",
      "manifest",
      "publishedAt",
      "version",
      "yanked",
    ]);
  });

  it("refuses an emptied optional rather than reading it as absent", () => {
    // §4.3's convention: optional is omitted, never emptied. A client reading `iconUrl: ""` as a
    // URL fetches the page it is already on, and `description: ""` renders a blank line.
    const entry = golden["catalogPage"] as { entries: Record<string, unknown>[] };
    const row = entry.entries[0]!;
    expect(PluginCatalogEntry.safeParse({ ...row, description: "" }).success).toBe(false);
    expect(PluginCatalogEntry.safeParse({ ...row, iconUrl: "" }).success).toBe(false);
  });

  it("refuses a `latest` a page row cannot render", () => {
    const row = (golden["catalogPage"] as { entries: Record<string, unknown>[] }).entries[0]!;
    const { latest: _latest, ...withoutLatest } = row;
    expect(PluginCatalogEntry.safeParse(withoutLatest).success).toBe(false);
  });
});

describe("PluginRegistryPath", () => {
  /*
    Root-relative and nothing else, because every URL in a response is joined onto the registry the
    user configured. A registry that answered `//evil.example/x` would hand the client a
    protocol-relative URL that `new URL(path, base)` resolves to *another origin*; `/\evil.example`
    is the same trick through a separator some URL parsers normalise. The grammar is the fence, so
    the join never has to be the one that notices.
  */
  it("takes the paths the registry actually sends", () => {
    for (const path of [
      "/registry/v1/plugins/acme.widgets/icon",
      "/registry/v1/plugins/acme.widgets/versions/1.0.10/download?platform=any",
    ]) {
      expect(PluginRegistryPath.safeParse(path).success).toBe(true);
    }
  });

  it("refuses anything that could name another origin", () => {
    for (const path of [
      "",
      "//evil.example/x",
      "/\\evil.example/x",
      "https://evil.example/x",
      "registry/v1/plugins",
      "/registry/v1/plugins\nSet-Cookie: x",
      " /registry/v1/plugins",
    ]) {
      expect(PluginRegistryPath.safeParse(path).success, path).toBe(false);
    }
  });
});

describe("PluginPublisherName", () => {
  // The half of an id before the dot, held to `PluginId`'s own segment grammar — a name `PluginId`
  // cannot spell would be a namespace nothing could be published under. `publisherName` in
  // services/api/internal/registry/auth.go is the same regex.
  it("agrees with the registry's own grammar", () => {
    for (const name of ["acme", "acme-labs", "a", "0acme"]) {
      expect(PluginPublisherName.safeParse(name).success, name).toBe(true);
    }
    for (const name of ["", "Acme", "-acme", "acme.labs", "acme_labs", "a".repeat(65)]) {
      expect(PluginPublisherName.safeParse(name).success, name).toBe(false);
    }
  });
});

describe("PLUGIN_REGISTRY_ROUTE_PREFIX", () => {
  it("is what the golden's own URLs are built from", () => {
    // The Go side builds these from `registry.RoutePrefix`; the client joins them onto a base. If
    // the two spellings ever part company, the fixture is where it shows.
    const version = golden["catalogVersion"] as { assets: { url: string }[] };
    const entry = (golden["catalogPage"] as { entries: { iconUrl: string }[] }).entries[0]!;
    for (const url of [version.assets[0]!.url, entry.iconUrl]) {
      expect(url.startsWith(`${PLUGIN_REGISTRY_ROUTE_PREFIX}/`), url).toBe(true);
    }
  });
});

describe("DEFAULT_REGISTRY_URL", () => {
  it("is an official https origin and never localhost", () => {
    expect(DEFAULT_REGISTRY_URL).toMatch(/^https:\/\//);
    expect(DEFAULT_REGISTRY_URL).not.toMatch(/localhost|127\.0\.0\.1/);
    // A base, not a route: the client joins `/registry/v1/...` onto it, so a trailing slash or an
    // embedded prefix would produce a path no route serves.
    expect(DEFAULT_REGISTRY_URL).not.toMatch(/\/$/);
    expect(DEFAULT_REGISTRY_URL).not.toMatch(/\/registry/);
  });
});

describe("PluginCatalogAsset", () => {
  it("refuses a digest that is not a sha256 and a size that is not a count", () => {
    const asset = (golden["catalogVersion"] as { assets: Record<string, unknown>[] }).assets[0]!;
    expect(PluginCatalogAsset.safeParse({ ...asset, sha256: "nope" }).success).toBe(false);
    expect(PluginCatalogAsset.safeParse({ ...asset, sizeBytes: -1 }).success).toBe(false);
    expect(PluginCatalogAsset.safeParse({ ...asset, sizeBytes: 1.5 }).success).toBe(false);
    // The download route, not a presigned URL — a presigned URL expires inside a cacheable response.
    expect(
      PluginCatalogAsset.safeParse({ ...asset, url: "https://objects.example/x?X-Amz-Signature=y" })
        .success,
    ).toBe(false);
  });
});
