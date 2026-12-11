/** @scope spec://codkit/modules/codkit/PROP-007#PUBLISH-FORMS */
// The tip `publish` delivers, in one of the three forms of PROP-007
// ##PUBLISH-FORMS: the checked history as it is, one squashed commit on the pin
// (##PUBLISH-SQUASH), or one squashed commit without a parent
// (##PUBLISH-ORPHAN) - the squashed tree scrubbed under --scrub
// (##PUBLISH-SCRUB), and every form without its git-lfs content under --no-lfs
// (##PUBLISH-NO-LFS) or with it embedded under --embed-lfs (##PUBLISH-EMBED-LFS).
// Every object is written into the disposable fork; nothing here pushes.
import { join } from 'node:path';
import { loadConventions } from './conventionsFile.js';
import { gitOk } from './gitx.js';
import { ckError } from './messages.js';
import { lfsObjectsOf } from './publishExportLfs.js';
import { dropLfsContent, embedLfsContent, lfsCommit } from './publishLfs.js';
import { reportScrub, scrubReleaseTree, squashCommit, treeOf } from './publishRelease.js';
import { scrubSettingsOf, vocabularySources } from './publishVocabulary.js';
import { pinCommitDate } from './syncEngine.js';
import { localPinShaOf } from './treeIdentity.js';
/** ##PUBLISH-EMBED-LFS: `--no-lfs` and `--embed-lfs` exclude each other; both are refused before any gate. */
export function lfsFlagsRefusal() {
    return ckError('CONFIG', '--no-lfs and --embed-lfs exclude each other', '--no-lfs leaves the git-lfs content out of the release, --embed-lfs puts it in as ordinary files: give one of them');
}
/** ##PUBLISH-ORPHAN: `--orphan` is a modifier of `--squash`; alone it is refused before any gate. */
export function orphanRefusal() {
    return ckError('CONFIG', '--orphan needs --squash', '--orphan writes the squashed commit without a parent; add --squash with --author and --message-file');
}
/**
 * The published tip in the form the flags ask for. Without `--squash` it is the
 * checked tip - followed by one generated commit that leaves out the git-lfs
 * content under `--no-lfs`, or embeds it under `--embed-lfs`; with it, one
 * commit over the tree the checked history ends at - scrubbed under `--scrub`,
 * without git-lfs content under `--no-lfs`, with it embedded under
 * `--embed-lfs` - on the pin, or without a parent under `--orphan`. A scrub or
 * a rewrite that leaves anything behind is reported, and nothing is committed.
 */
export function shapeTip(request) {
    if (request.squash === null || request.squashDate === null)
        return generatedTip(request);
    const scratchDir = join(request.workspaceRoot, 'release');
    let tree = treeOf(request.treeDir, request.checkedTip);
    let scrubReport = null;
    if (request.scrub) {
        const scrubbed = scrubbedTree(request, scratchDir);
        scrubReport = scrubbed.report;
        if (scrubbed.report.leftovers.length > 0)
            return { ok: false, status: 'scrub-failed', scrub: scrubbed.report, lfs: null };
        tree = scrubbed.tree;
    }
    let lfsReport = null;
    if (request.noLfs || request.embedLfs) {
        const outcome = lfsShaped(request, tree);
        lfsReport = outcome.report;
        if (outcome.leftovers.length > 0)
            return { ok: false, status: 'lfs-failed', scrub: scrubReport, lfs: outcome.report };
        tree = outcome.tree;
    }
    const localPinSha = localPinShaOf(request.treeDir, request.config);
    const parent = request.orphan ? null : localPinSha;
    const tip = squashCommit({ treeDir: request.treeDir, scratchDir, tree, parent, request: request.squash, date: request.squashDate });
    const author = `${request.squash.author.name} <${request.squash.author.email}>`;
    const base = parent === null ? 'without a parent' : `on ${parent.slice(0, 12)}`;
    request.out.info(`squash: ${request.checkedTip.slice(0, 12)} -> ${tip.slice(0, 12)} ${base} (tree ${tree.slice(0, 12)})`);
    return { ok: true, tip, squash: { parent, tree, unsquashedTip: request.checkedTip, author }, scrub: scrubReport, lfs: lfsReport };
}
/** The third form: the checked history, and under a git-lfs flag one more generated commit when the tree changes. */
function generatedTip(request) {
    if (!request.noLfs && !request.embedLfs)
        return { ok: true, tip: request.checkedTip, squash: null, scrub: null, lfs: null };
    const tree = treeOf(request.treeDir, request.checkedTip);
    const outcome = lfsShaped(request, tree);
    if (outcome.leftovers.length > 0)
        return { ok: false, status: 'lfs-failed', scrub: null, lfs: outcome.report };
    if (outcome.tree === tree)
        return { ok: true, tip: request.checkedTip, squash: null, scrub: null, lfs: outcome.report };
    const tip = lfsCommit({
        kind: request.embedLfs ? 'embed' : 'drop',
        treeDir: request.treeDir,
        parent: request.checkedTip,
        tree: outcome.tree,
        patchSetCommit: request.patchSetSha,
        pinTag: request.config.pin.tag ?? '',
        pinSha: request.config.pin.sha,
        date: pinCommitDate(request.treeDir, localPinShaOf(request.treeDir, request.config))
    });
    request.out.info(`${lfsWord(request)}: ${request.checkedTip.slice(0, 12)} -> ${tip.slice(0, 12)} (tree ${outcome.tree.slice(0, 12)})`);
    return { ok: true, tip, squash: null, scrub: null, lfs: outcome.report };
}
/** The word of the git-lfs flag of the run, as its info lines open. */
function lfsWord(request) {
    return request.embedLfs ? 'embed-lfs' : 'no-lfs';
}
/**
 * ##PUBLISH-NO-LFS or ##PUBLISH-EMBED-LFS over one tree, reported line by line;
 * every leftover of the check is an error.
 */
function lfsShaped(request, tree) {
    const word = lfsWord(request);
    const scratchDir = join(request.workspaceRoot, 'lfs');
    const embedded = { objects: 0, bytes: 0 };
    const outcome = request.embedLfs
        ? embedLfsContent({ treeDir: request.treeDir, scratchDir, tree, blobsOf: objectBlobs(request, embedded) })
        : dropLfsContent({ treeDir: request.treeDir, scratchDir, tree });
    for (const leftover of outcome.leftovers) {
        const rules = leftover.rules.map((rule) => `${rule.file}:${rule.line} (${rule.text})`).join(', ');
        request.out.addError({
            code: 'CONFIG',
            message: leftover.path === null
                ? `--${word} left a rule that names filter=lfs: ${rules}`
                : `--${word} left ${leftover.path} to git-lfs: its filter still resolves to lfs; the rule comes from ${rules === '' ? 'an attribute file above it that names no filter=lfs in a line of its own' : rules}`,
            hint: `the rewrite removes a rule that names a pattern and filter=lfs, not a macro or another form: change the attributes through the patch set, or publish without --${word}; nothing was pushed or exported`
        });
    }
    if (outcome.leftovers.length > 0)
        return outcome;
    if (outcome.tree === tree) {
        request.out.info(`${word}: the tree carries no git-lfs content and no git-lfs rule; nothing was ${request.embedLfs ? 'embedded' : 'left out'}`);
        return outcome;
    }
    for (const rewrite of outcome.rewrites) {
        request.out.info(`${word}: ${rewrite.path}: ${rewrite.rules} rule(s) removed${rewrite.removed ? '; nothing is left, the file is left out' : ''}`);
    }
    request.out.info(request.embedLfs
        ? `embed-lfs: ${outcome.report.embedded.length} git-lfs path(s) embedded from ${embedded.objects} object(s) of ${embedded.bytes} byte(s), ${outcome.report.attributes.length} attribute file(s) changed`
        : `no-lfs: ${outcome.report.dropped.length} git-lfs path(s) left out, ${outcome.report.attributes.length} attribute file(s) changed`);
    return outcome;
}
/**
 * ##PUBLISH-EMBED-LFS: the blob of each path's object, the object found in the
 * git-lfs storage of the fork tree and checked against its pointer before it is
 * written into the disposable fork as it is - no filter runs. `embedded` counts
 * the objects and their bytes.
 */
function objectBlobs(request, embedded) {
    return (content) => {
        const objects = lfsObjectsOf(content, { forkTree: request.forkTree, pinSha: localPinShaOf(request.forkTree, request.config) });
        const stored = gitOk({
            args: ['hash-object', '-w', '--no-filters', '--stdin-paths'],
            cwd: request.treeDir,
            input: objects.map((object) => `${object.source}\n`).join('')
        }, { code: 'LFS', message: 'cannot write the git-lfs objects of the release into the disposable fork' }).stdout.split('\n');
        embedded.objects = objects.length;
        embedded.bytes = objects.reduce((sum, object) => sum + object.size, 0);
        return new Map(objects.flatMap((object, index) => object.paths.map((path) => [path, stored[index] ?? ''])));
    };
}
/** ##PUBLISH-SCRUB: the scrubbed release tree, every leftover reported as an error. */
function scrubbedTree(request, scratchDir) {
    const learned = vocabularySources({
        snapshotDir: request.snapshotDir,
        type: request.type,
        config: request.config,
        patchSetSha: request.patchSetSha,
        settings: scrubSettingsOf(request.publishConfig?.scrub)
    });
    const configuredRoots = request.publishConfig?.scrub?.specRoots ?? [];
    for (const root of learned.missing.filter((entry) => configuredRoots.includes(entry))) {
        request.out.warn(`publish.scrub.specRoots entry ${root} names no directory of the published commit`);
    }
    const scrubbed = scrubReleaseTree({
        treeDir: request.treeDir,
        scratchDir,
        pinSha: localPinShaOf(request.treeDir, request.config),
        tip: request.checkedTip,
        conventions: loadConventions(request.type, request.snapshotDir),
        exclude: request.exclude,
        references: learned.sources
    });
    reportScrub(request.out, scrubbed.report);
    for (const leftover of scrubbed.report.leftovers) {
        const where = `${leftover.path}${leftover.line === null ? ' (binary)' : `:${leftover.line}: ${leftover.text}`}`;
        request.out.addError(leftover.tokens.length === 0
            ? {
                code: 'CONFIG',
                message: `the scrubbed release still carries tooling: ${where}`,
                hint: 'leave the file out through publish.exclude, or change it in the patch set; nothing was pushed'
            }
            : {
                code: 'CONFIG',
                message: `the scrubbed release still carries a reference (${leftover.tokens.join(', ')}): ${where}`,
                hint: 'reword the place in the patch set, or name the token in publish.scrub.allow if the release may carry it; nothing was pushed'
            });
    }
    return scrubbed;
}
