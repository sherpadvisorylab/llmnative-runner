// 2.18 (#13): the image of a runner built FROM llmnative-runner, as its environment declares it.
import { describe, expect, it } from 'vitest';
import { readConfig } from '../../../server/src/config.ts';

describe('the image of a runner built FROM this one (2.18)', () => {
    it('both variables: its repository and its version', () => {
        const config = readConfig({ RUNNER_VERSION: '2.18.0', RUNNER_IMAGE: 'ghcr.io/acme/app-runner', RUNNER_IMAGE_VERSION: '0.75.0', RUNNER_UPDATE_VARIABLE: 'APP_RUNNER_VERSION' });
        expect(config.image).toEqual({ repository: 'ghcr.io/acme/app-runner', version: '0.75.0' });
        expect(config.version).toBe('2.18.0');
        expect(config.updateVariable).toBe('APP_RUNNER_VERSION');
    });

    it('one without the other, or not an image and a version: none', () => {
        expect(readConfig({ RUNNER_IMAGE: 'ghcr.io/acme/app-runner' }).image).toBeUndefined();
        expect(readConfig({ RUNNER_IMAGE_VERSION: '0.75.0' }).image).toBeUndefined();
        expect(readConfig({ RUNNER_IMAGE: 'ghcr.io/acme/app-runner', RUNNER_IMAGE_VERSION: 'dev' }).image).toBeUndefined();
        expect(readConfig({ RUNNER_IMAGE: 'Not An Image', RUNNER_IMAGE_VERSION: '0.75.0' }).image).toBeUndefined();
        expect(readConfig({}).image).toBeUndefined();
    });
});
