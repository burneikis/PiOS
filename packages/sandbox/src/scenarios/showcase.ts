import { scenario } from "../scenario.ts";
import { say, think, tool, user } from "../transcript.ts";

/**
 * What the README's screenshots show. Everything in it is made up: a hiking
 * app, its API and its handbook. The capture scripts find rows by the session
 * names here, so rename them in both places.
 */

const AREA_TS = `import { tilesIn, type Bounds } from "./tiles";

export interface SavedArea {
  name: string;
  bounds: Bounds;
  maxZoom: number;
}

export function sizeOf(area: SavedArea): number {
  return tilesIn(area.bounds, area.maxZoom).length * 14_000;
}
`;

const E2E_SH = `for spec in search routes imports elevation offline; do
  echo "ok  $spec.spec.ts"
  sleep 1
done
echo "    sharing.spec.ts, 14 of 31"
sleep 3600
`;

const CACHE = "Cache elevation tiles, so we stop asking the provider for the same ones";
const FLAKY = "The GPX import test fails about one run in five. Find out why.";

export default scenario("showcase", {
  description: "The README's screenshots: a believable day of work, with a question open and a job running.",
  active: "offline-maps",
  usage: { session: 41, weekly: 23 },
  sessions: [
    {
      id: "trailmap",
      name: "offline maps",
      minutesAgo: 12,
      repo: {
        branch: "offline-maps",
        base: {
          "README.md": "# Trailmap\n\nPlan a hike and take the map with you.\n",
          "package.json": '{\n  "name": "trailmap",\n  "private": true\n}\n',
          "src/map/view.ts": 'export function openMap(id: string) {\n  return fetch(`/maps/${id}`);\n}\n',
          "src/map/tiles.ts": "export type Bounds = [number, number, number, number];\n\nexport const tilesIn = (bounds: Bounds, zoom: number) => [];\n",
          "src/routes/plan.ts": "export const plan = () => [];\n",
          "scripts/e2e.sh": E2E_SH,
          "docs/maps.md": "# Maps\n\nMaps need a connection.\n",
          "test/map.test.ts": 'import { openMap } from "../src/map/view";\n',
        },
        commits: [
          { message: "Show the scale on the map", files: { "src/map/scale.ts": "export const scale = 1;\n" } },
          { message: "Count the tiles in an area", files: { "src/map/count.ts": "export const count = 0;\n" } },
        ],
        branches: ["main", "gpx-import"],
        remote: {},
        staged: { "src/map/area.ts": AREA_TS, "test/area.test.ts": 'import { sizeOf } from "../src/map/area";\n' },
        modified: {
          "src/map/view.ts":
            'import { savedArea } from "./store";\n\nexport async function openMap(id: string) {\n  return (await savedArea(id)) ?? fetch(`/maps/${id}`);\n}\n',
          "docs/maps.md": "# Maps\n\nSave an area to use it without a connection.\n",
        },
        untracked: { "src/map/store.ts": "export const savedArea = async (id: string) => null;\n" },
      },
      entries: [
        user("Let people save an area of the map and use it without a connection"),
        think("Find where tiles are loaded first.", "I'll look at how the map loads its tiles."),
        ...tool("m1", "grep", { pattern: "fetch\\(", path: "src/map" }, "src/map/view.ts:2:   return fetch(`/maps/${id}`);"),
        ...tool("m2", "write", { path: "src/map/area.ts", content: AREA_TS }, "Wrote src/map/area.ts"),
        ...tool(
          "m3",
          "edit",
          {
            path: "src/map/view.ts",
            edits: [{ oldText: "return fetch(`/maps/${id}`);", newText: "return (await savedArea(id)) ?? fetch(`/maps/${id}`);" }],
          },
          "Edited src/map/view.ts",
        ),
        ...tool("m4", "bash", { command: "pnpm test" }, "Test Files  24 passed\n     Tests  128 passed"),
        say("Done, and all 128 tests pass. A map now opens from the saved area first and only then asks the server."),
        user("How much space does an area take?"),
        say(
          "For a day's hike, about 10 by 10 km:\n\n" +
            "| Detail | Tiles | Size |\n| --- | --- | --- |\n| Overview | 40 | 0.6 MB |\n| Trails | 610 | 8.5 MB |\n| Every path | 2,400 | 34 MB |\n\n" +
            "I'd save **Trails** by default and offer the rest under `maxZoom`.",
        ),
      ],
    },
    {
      id: "trailmap-api",
      name: "elevation cache",
      minutesAgo: 3,
      repo: { base: { "src/elevation.ts": "export const elevation = () => 0;\n", "README.md": "# Trailmap API\n" } },
      entries: [
        user("Why is the elevation profile slow?"),
        ...tool("e1", "bash", { command: "pnpm bench elevation" }, "profile  p50 840 ms  p95 2.1 s"),
        say("Every profile asks the provider again, for tiles that never change. Keeping them would take a profile from **840 ms** to about **30 ms**."),
      ],
    },
    {
      id: "e2e",
      name: "end to end tests",
      sharesFolderOf: "trailmap",
      minutesAgo: 25,
      entries: [user("Move the browser tests to the new router"), say("All five files are on the new router.")],
    },
    {
      id: "handbook",
      name: "release checklist",
      minutesAgo: 26 * 60,
      onDisk: true,
      repo: { base: { "release.md": "# Releasing\n" } },
      entries: [user("Turn the release notes into a checklist"), say("The checklist is in `release.md`.")],
    },
    {
      id: "search",
      name: "search by region",
      sharesFolderOf: "trailmap",
      minutesAgo: 30 * 60,
      onDisk: true,
      entries: [user("Let people search for hikes by region"), say("Search takes a region now.")],
    },
    {
      id: "rate-limits",
      name: "rate limits",
      sharesFolderOf: "trailmap-api",
      minutesAgo: 51 * 60,
      onDisk: true,
      entries: [user("Limit the public routes"), say("Every public route takes 60 requests a minute.")],
    },
    {
      id: "photos",
      name: "photo uploads from the trail",
      sharesFolderOf: "trailmap-api",
      minutesAgo: 75 * 60,
      onDisk: true,
      entries: [user("Uploads fail on a weak signal"), say("Uploads carry on where they stopped.")],
    },
  ],
  turns: [
    { prompt: CACHE, acts: "ASK_QUESTIONS", says: "I'll build it on that." },
    { prompt: "Run them all in the background", acts: "BACKGROUND bash scripts/e2e.sh", says: "They're running. I'll look at the results when they finish." },
    { prompt: "Morning! Where does everything stand?", acts: "LIST_SESSIONS", says: "The elevation cache has a question for you. The browser tests are still running." },
    { prompt: "Have someone look at the flaky import test", acts: `PILOT_START trailmap: flaky import test: ${FLAKY}`, says: "Started. I'll tell you what it finds." },
    { prompt: FLAKY, acts: "SLOW_WORK", says: "The test reads the file before it is written. It waits for the import now, and passed 200 runs in a row." },
  ],
  sends: [
    { to: "e2e", text: "Run them all in the background" },
    { to: "trailmap-api", text: CACHE },
    { to: "pilot", text: "Morning! Where does everything stand?" },
    { to: "pilot", text: "Have someone look at the flaky import test" },
  ],
});
