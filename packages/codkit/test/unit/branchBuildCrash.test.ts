// unit: the test-only crash of the branch build (PROP-013 ##BRANCH-BUILD-CRASH-TESTS).

import { describe, expect, it } from 'vitest';
import {
	BRANCH_BUILD_CRASH_ENV,
	BRANCH_BUILD_CRASH_EXIT_CODE,
	BRANCH_BUILD_CRASH_STAGES,
	branchBuildCrashCheckpoint
} from '../../src/lib/branchBuildCrash.ts';
import { isCkError } from '../../src/lib/messages.ts';

function refusal(run: () => unknown): { code: string; message: string } {
	try {
		run();
	} catch (error) {
		if (!isCkError(error)) throw error;
		return { code: error.code, message: error.message };
	}
	throw new Error('expected a refusal');
}

describe('branch build test-only crash injection', () => {
	it('is absent without the opt-in variable', () => {
		expect(branchBuildCrashCheckpoint(undefined, false)).toBeUndefined();
		expect(branchBuildCrashCheckpoint('', false)).toBeUndefined();
	});

	it('refuses an unknown stage as CONFIG before a checkpoint exists', () => {
		const refused = refusal(() => branchBuildCrashCheckpoint('not-a-stage', true));
		expect(refused.code).toBe('CONFIG');
		expect(refused.message).toContain(`${BRANCH_BUILD_CRASH_ENV} names an unknown branch build stage`);
	});

	it('refuses every activation outside the test runtime', () => {
		for (const stage of BRANCH_BUILD_CRASH_STAGES) {
			const refused = refusal(() => branchBuildCrashCheckpoint(stage, false));
			expect(refused.code, stage).toBe('CONFIG');
			expect(refused.message, stage).toContain('disabled outside the test runtime');
		}
	});

	it('hard-exits with its own code at the validated stage', () => {
		const exits: number[] = [];
		const checkpoint = branchBuildCrashCheckpoint('scratch-written', true, (exitCode): never => {
			exits.push(exitCode);
			throw new Error('hard exit');
		});
		if (checkpoint === undefined) throw new Error('checkpoint missing');
		expect(() => checkpoint('scratch-written')).toThrow('hard exit');
		expect(exits).toEqual([BRANCH_BUILD_CRASH_EXIT_CODE]);
	});
});
