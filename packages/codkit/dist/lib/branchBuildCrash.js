/** @scope spec://codkit/modules/codkit/PROP-013#BRANCH-BUILD-CRASH-TESTS */
// Test-only hard-process interruption of the branch build through the real CLI,
// in the shape of the save replay and sync seams: the environment variable
// names a stage, the checkpoint hard-exits the first time the stage is reached,
// and both are refused outside the test runtime. The one stage is the window
// that leaves debris behind - the scratch index of the input commits on disk
// under `.codkit/tmp` - which `codkit gc` has a class for.
import { ckError } from './messages.js';
export const BRANCH_BUILD_CRASH_ENV = 'CODKIT_TEST_BRANCH_BUILD_CRASH_AT';
export const BRANCH_BUILD_CRASH_EXIT_CODE = 86;
export const BRANCH_BUILD_CRASH_STAGES = ['scratch-written'];
/** Validate the opt-in once at the command boundary and return the checkpoint the engine calls. */
export function branchBuildCrashCheckpoint(crashAt, testBuild, terminate = hardExit) {
    if (crashAt === undefined || crashAt === '') {
        return undefined;
    }
    if (!BRANCH_BUILD_CRASH_STAGES.includes(crashAt)) {
        throw ckError('CONFIG', `${BRANCH_BUILD_CRASH_ENV} names an unknown branch build stage`, `use one of: ${BRANCH_BUILD_CRASH_STAGES.join(', ')}`);
    }
    if (!testBuild) {
        throw ckError('CONFIG', `${BRANCH_BUILD_CRASH_ENV} is disabled outside the test runtime`, 'unset the test-only crash injection variable');
    }
    return (stage) => {
        if (stage === crashAt) {
            terminate(BRANCH_BUILD_CRASH_EXIT_CODE);
        }
    };
}
function hardExit(exitCode) {
    // Deliberately bypasses catch/finally: the scratch and the tree lock stay
    // behind exactly as an uncatchable process loss in that window leaves them.
    process.exit(exitCode);
}
