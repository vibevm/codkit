/** @scope spec://codkit/modules/codkit/PROP-007#root */
import { pinKey, pinData } from '../lib/pinIdentity.ts';
// Thin forecast command adapter.

import type { CommandContext, CommandDefinition } from '../lib/command.ts';
import { EXIT_CHECK_FAILED, EXIT_ENVIRONMENT, EXIT_OK, commandFlagValue, forkResolution, requireProjectType } from '../lib/command.ts';
import type { CodkitConfig } from '../lib/configFile.ts';
import { forecastUpgrade } from '../lib/forecast.ts';
import type { ForecastArtifact, ForecastReport } from '../lib/forecast.ts';
import { runGit } from '../lib/gitx.ts';
import type { JsonValue } from '../lib/jsonOut.ts';
import { ckError } from '../lib/messages.ts';
import { formatForkTreeLine } from '../lib/paths.ts';
import { checkTree, formatCheckLine } from '../lib/treeIdentity.ts';

const REF = '--ref';
const TARGET_LAYER_REF = '--target-layer-ref';

function resolveLocalGitCommit(repoDir: string, ref: string): string | null {
	const result = runGit({ args: ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], cwd: repoDir });
	const sha = result.stdout.trim();
	return result.status === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

async function run(ctx: CommandContext): Promise<number> {
	const config = requireConfig(ctx.config);
	const requestedRef = commandFlagValue(ctx.commandFlags, REF);
	const requestedLayerRef = commandFlagValue(ctx.commandFlags, TARGET_LAYER_REF);
	if (ctx.flags.ci && requestedRef === null) {
		throw ckError(
			'CONFIG',
			'forecast --ci requires an explicit --ref',
			'pass an immutable target explicitly, for example: codkit forecast --ci --ref <commit>'
		);
	}
	if (requestedLayerRef !== null && requestedLayerRef.trim() === '') {
		throw ckError(
			'CONFIG',
			'forecast --target-layer-ref must not be empty',
			'pass one local commit, tag, or branch name for the secondary upstream layer'
		);
	}

	const type = requireProjectType(ctx);
	if (requestedLayerRef !== null && type.upstreamBase?.withLayerRef === undefined) {
		throw ckError(
			'CONFIG',
			`project type ${type.id} does not declare a secondary upstream layer, so --target-layer-ref cannot be used`,
			'drop --target-layer-ref for single-layer project types'
		);
	}

	const resolution = forkResolution(ctx);
	ctx.out.setForkTree(resolution.path, resolution.source);
	ctx.out.info(formatForkTreeLine(resolution));
	if (resolution.warning !== null) ctx.out.warn(resolution.warning);
	const identity = checkTree(resolution, config, { mode: 'read', type });
	if (ctx.flags.verbose) {
		for (const check of identity.checks) ctx.out.diag(formatCheckLine(check));
	}
	if (identity.fatal !== null) {
		ctx.out.addError(identity.fatal.toPayload());
		return EXIT_ENVIRONMENT;
	}

	let targetType = undefined;
	if (requestedLayerRef !== null && type.upstreamBase?.withLayerRef !== undefined) {
		try {
			targetType = type.upstreamBase.withLayerRef({
				treeDir: resolution.path,
				ref: requestedLayerRef,
				resolveGitCommit: resolveLocalGitCommit
			});
		} catch (error) {
			throw ckError(
				'PIN-UNREACHABLE',
				error instanceof Error ? error.message : String(error),
				'fetch the secondary upstream ref locally, then retry; forecast never reaches the network'
			);
		}
	}

	const result = forecastUpgrade({
		patchesDir: ctx.patchesDir,
		treeDir: resolution.path,
		config,
		type,
		ref: requestedRef,
		...(requestedLayerRef === null ? {} : { targetLayerRef: requestedLayerRef }),
		...(targetType === undefined ? {} : { targetType })
	});
	render(ctx, result.report);
	ctx.out.setData(reportData(result.report));
	return result.exitCode === 0 ? EXIT_OK : EXIT_CHECK_FAILED;
}

function render(ctx: CommandContext, report: ForecastReport): void {
	const layerSuffix = report.targetLayerRef === undefined ? '' : ` + layer ${report.targetLayerRef}`;
	ctx.out.info(
		`forecast: ${pinKey(report.sourcePin)}@${report.sourcePin.sha.slice(0, 8)} -> ${report.ref.input} (${report.ref.sha.slice(0, 8)})${layerSuffix}`
	);
	ctx.out.info(`outcomes: ${outcomeCounts(report)}`);
	if (report.owners.length === 0) {
		ctx.out.info('forecast: no non-clean artifacts');
		return;
	}
	for (const group of report.owners) {
		ctx.out.info(`${group.owner}: ${group.artifacts.length} non-clean artifact(s)`);
		for (const artifact of group.artifacts) ctx.out.info(`  ${renderArtifact(artifact)}`);
	}
}

function outcomeCounts(report: ForecastReport): string {
	return Object.entries(report.counts.byOutcome)
		.map(([outcome, count]) => `${outcome} ${count}`)
		.join(', ');
}

function renderArtifact(artifact: ForecastArtifact): string {
	const approximate = artifact.cause.approx ? '~' : '';
	return `${artifact.outcome} ${artifact.id} [${artifact.layer}] ${artifact.target} cause ${approximate}${artifact.cause.sha.slice(0, 8)} (${artifact.artifact})`;
}

function reportData(report: ForecastReport): JsonValue {
	return {
		sourcePin: pinData(report.sourcePin),
		ref: { ...report.ref },
		...(report.targetLayerRef === undefined ? {} : { targetLayerRef: report.targetLayerRef }),
		counts: { total: report.counts.total, nonClean: report.counts.nonClean, byOutcome: { ...report.counts.byOutcome } },
		owners: report.owners.map((group) => ({
			owner: group.owner,
			artifacts: group.artifacts.map((artifact) => ({
				id: artifact.id,
				artifact: artifact.artifact,
				layer: artifact.layer,
				target: artifact.target,
				outcome: artifact.outcome,
				cause: { ...artifact.cause }
			}))
		}))
	};
}

function requireConfig(config: CodkitConfig | null): CodkitConfig {
	if (config === null) {
		throw ckError(
			'CONFIG',
			'codkit.json was not found in the patchset root: forecast needs the current pin',
			'run forecast from a patchset checkout that carries codkit.json'
		);
	}
	return config;
}

export const forecastCommand: CommandDefinition = {
	name: 'forecast',
	summary: 'classify the complete delta against a local future upstream ref',
	configMode: 'load',
	maxArgs: 0,
	commandFlags: [REF, TARGET_LAYER_REF],
	run
};
