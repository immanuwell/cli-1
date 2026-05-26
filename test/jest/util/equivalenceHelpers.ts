/**
 * Helpers for comparing snyk test behavior with the
 * `internal_snyk_cli_use_unified_test_api_for_os_cli_test` feature flag off
 * vs on. The two FF states route through different code paths and post to
 * different backend endpoints (`/test-dep-graph` vs `/rest/orgs/:orgId/tests`),
 * but the dep graphs they carry should be equivalent and the user-visible
 * outputs (exit code, identified targets) should match.
 */

import { FakeServer } from '../../acceptance/fake-server';
import { runSnykCLI } from './runSnykCLI';
import { RunCommandOptions } from './runCommand';

export const UNIFIED_TEST_API_FF =
  'internal_snyk_cli_use_unified_test_api_for_os_cli_test';

export type FlowCapture = {
  code: number;
  stdout: string;
  stderr: string;
  depGraphs: NormalizedDepGraph[];
  targets: string[];
};

export type EquivalenceResult = {
  legacy: FlowCapture;
  unified: FlowCapture;
};

export type NormalizedDepGraph = {
  pkgManager: string;
  pkgs: Array<{ id: string; name: string; version: string }>;
  nodes: Array<{ pkgId: string; depIds: string[] }>;
};

type RawDepGraph = {
  pkgManager?: { name?: string };
  pkgs?: Array<{ id?: string; info?: { name?: string; version?: string } }>;
  graph?: {
    rootNodeId?: string;
    nodes?: Array<{
      nodeId?: string;
      pkgId?: string;
      deps?: Array<{ nodeId?: string }>;
    }>;
  };
};

/**
 * Runs `snyk test` twice against the same fakeServer: once with the unified
 * test API FF off (legacy TS path, posts to /test-dep-graph) and once with
 * the FF on (os-flows path, posts to /rest/orgs/:orgId/tests). The server is
 * restored between runs so each capture sees only its own requests.
 */
export async function runBothFlows(
  cwd: string,
  argsString: string,
  server: FakeServer,
  env: Record<string, string | undefined>,
  runOptions: RunCommandOptions = {},
): Promise<EquivalenceResult> {
  const args = argsString.includes('--json')
    ? argsString
    : `${argsString} --json`;

  server.restore();
  server.setFeatureFlag(UNIFIED_TEST_API_FF, false);
  const legacyRun = await runSnykCLI(args, { ...runOptions, cwd, env });
  const legacy = captureFlow(legacyRun, server, 'legacy');

  server.restore();
  server.setFeatureFlag(UNIFIED_TEST_API_FF, true);
  const unifiedRun = await runSnykCLI(args, { ...runOptions, cwd, env });
  const unified = captureFlow(unifiedRun, server, 'unified');
  server.restore();

  return { legacy, unified };
}

function captureFlow(
  run: { code: number; stdout: string; stderr: string },
  server: FakeServer,
  mode: 'legacy' | 'unified',
): FlowCapture {
  const requests = server.getRequests();
  const submissions =
    mode === 'legacy'
      ? extractLegacySubmissions(requests)
      : extractUnifiedSubmissions(requests);

  const depGraphs = submissions
    .map((s) => normalizeDepGraph(s.depGraph))
    .filter((g): g is NormalizedDepGraph => g !== null);
  const targets = submissions.map((s) => s.targetFile).filter((t) => !!t);

  return { code: run.code, stdout: run.stdout, stderr: run.stderr, depGraphs, targets };
}

type Submission = { depGraph: RawDepGraph | null; targetFile: string };

function extractLegacySubmissions(requests: any[]): Submission[] {
  return requests
    .filter(
      (r) =>
        r.method === 'POST' &&
        typeof r.url === 'string' &&
        r.url.includes('/test-dep-graph'),
    )
    .map((r) => ({
      depGraph: (r.body?.depGraph as RawDepGraph) ?? null,
      targetFile:
        (r.body?.targetFileRelativePath as string) ??
        (r.body?.targetFile as string) ??
        '',
    }));
}

function extractUnifiedSubmissions(requests: any[]): Submission[] {
  return requests
    .filter(
      (r) =>
        r.method === 'POST' &&
        typeof r.path === 'string' &&
        /^\/rest\/orgs\/[^/]+\/tests$/.test(r.path),
    )
    .map((r) => {
      const subject = r.body?.data?.attributes?.subject;
      return {
        depGraph: (subject?.dep_graph as RawDepGraph) ?? null,
        targetFile:
          (subject?.locator?.paths?.[0] as string) ??
          (subject?.target_file as string) ??
          '',
      };
    });
}

export function normalizeDepGraph(
  raw: RawDepGraph | null,
): NormalizedDepGraph | null {
  if (!raw || !raw.pkgs || !raw.graph?.nodes) return null;

  const pkgs = raw.pkgs
    .map((p) => ({
      id: p.id ?? '',
      name: p.info?.name ?? '',
      version: p.info?.version ?? '',
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const nodes = raw.graph.nodes
    .map((n) => ({
      pkgId: n.pkgId ?? '',
      depIds: (n.deps ?? [])
        .map((d) => d.nodeId ?? '')
        .sort((a, b) => a.localeCompare(b)),
    }))
    .sort((a, b) => a.pkgId.localeCompare(b.pkgId));

  return { pkgManager: raw.pkgManager?.name ?? '', pkgs, nodes };
}

export type EquivalenceDiff = { ok: boolean; reason?: string; detail?: unknown };

export type AssertOptions = {
  /** Set true for fixtures that legitimately produce no dep graph submissions
   *  (e.g. "no supported target files"). Otherwise zero submissions on both
   *  runs fails as inconclusive — it proves nothing about equivalence. */
  expectNoSubmissions?: boolean;
};

export function assertEquivalent(
  result: EquivalenceResult,
  options: AssertOptions = {},
): EquivalenceDiff {
  const { legacy, unified } = result;

  if (
    !options.expectNoSubmissions &&
    legacy.depGraphs.length === 0 &&
    unified.depGraphs.length === 0
  ) {
    return {
      ok: false,
      reason: 'inconclusive: both runs produced zero dep graph submissions',
      detail: {
        legacyExit: legacy.code,
        unifiedExit: unified.code,
        legacyStderr: legacy.stderr,
        unifiedStderr: unified.stderr,
      },
    };
  }

  if (legacy.code !== unified.code) {
    return {
      ok: false,
      reason: `exit code mismatch: legacy=${legacy.code} unified=${unified.code}`,
      detail: { legacyStderr: legacy.stderr, unifiedStderr: unified.stderr },
    };
  }

  if (legacy.depGraphs.length !== unified.depGraphs.length) {
    return {
      ok: false,
      reason: `project count mismatch: legacy=${legacy.depGraphs.length} unified=${unified.depGraphs.length}`,
      detail: { legacyTargets: legacy.targets, unifiedTargets: unified.targets },
    };
  }

  const legacyKeys = legacy.depGraphs.map(depGraphKey).sort();
  const unifiedKeys = unified.depGraphs.map(depGraphKey).sort();
  for (let i = 0; i < legacyKeys.length; i++) {
    if (legacyKeys[i] !== unifiedKeys[i]) {
      return {
        ok: false,
        reason: `dep graph mismatch at sorted index ${i}`,
        detail: {
          legacyGraph: legacy.depGraphs.find((g) => depGraphKey(g) === legacyKeys[i]),
          unifiedGraph: unified.depGraphs.find((g) => depGraphKey(g) === unifiedKeys[i]),
        },
      };
    }
  }

  const legacyTargets = [...legacy.targets].map(basename).sort();
  const unifiedTargets = [...unified.targets].map(basename).sort();
  for (let i = 0; i < legacyTargets.length; i++) {
    if (legacyTargets[i] !== unifiedTargets[i]) {
      return {
        ok: false,
        reason: `target file basename mismatch at sorted index ${i}`,
        detail: { legacy: legacyTargets[i], unified: unifiedTargets[i] },
      };
    }
  }

  return { ok: true };
}

function depGraphKey(g: NormalizedDepGraph): string {
  return JSON.stringify(g);
}

function basename(p: string): string {
  const parts = p.split(/[/\\]/);
  return parts[parts.length - 1] || p;
}
