import { expect } from 'chai';
import * as sinon from 'sinon';
import { mock } from './mocks/vscode-mock';
import {
    meetsSeverityThreshold,
    isVisibleForThreshold,
    getSeverityThreshold,
} from '../utils/severityThreshold';

describe('severityThreshold', () => {
    describe('meetsSeverityThreshold', () => {
        it('includes the threshold severity and above', () => {
            expect(meetsSeverityThreshold('Critical', 'High')).to.equal(true);
            expect(meetsSeverityThreshold('HIGH', 'High')).to.equal(true);
            expect(meetsSeverityThreshold('Medium', 'High')).to.equal(false);
            expect(meetsSeverityThreshold('Low', 'Medium')).to.equal(false);
        });

        it('includes everything for Informational, treating unknown severities as Informational', () => {
            expect(meetsSeverityThreshold('Low', 'Informational')).to.equal(true);
            expect(meetsSeverityThreshold('Info', 'Informational')).to.equal(true);
            expect(meetsSeverityThreshold('whatever', 'Low')).to.equal(false);
        });
    });

    describe('isVisibleForThreshold', () => {
        it('shows only High and above for the High threshold', () => {
            expect(isVisibleForThreshold('Critical', 'High')).to.equal(true);
            expect(isVisibleForThreshold('high', 'High')).to.equal(true);
            expect(isVisibleForThreshold('Medium', 'High')).to.equal(false);
            expect(isVisibleForThreshold('Low', 'High')).to.equal(false);
        });

        it('shows Medium and above for Medium, and Low and above for Low', () => {
            expect(isVisibleForThreshold('Medium', 'Medium')).to.equal(true);
            expect(isVisibleForThreshold('Low', 'Medium')).to.equal(false);
            expect(isVisibleForThreshold('Low', 'Low')).to.equal(true);
        });

        it('always shows Malicious, whatever the threshold', () => {
            expect(isVisibleForThreshold('Malicious', 'Critical')).to.equal(true);
            expect(isVisibleForThreshold('malicious', 'High')).to.equal(true);
        });

        it('keeps entries without a recognizable severity', () => {
            expect(isVisibleForThreshold(undefined, 'Critical')).to.equal(true);
            expect(isVisibleForThreshold('', 'High')).to.equal(true);
            expect(isVisibleForThreshold('OK', 'High')).to.equal(true);
        });
    });

    describe('getSeverityThreshold', () => {
        const stubSetting = (value: unknown) =>
            sinon.stub(mock.workspace, 'getConfiguration').callsFake(() => ({ get: () => value }) as any);

        afterEach(() => sinon.restore());

        it('returns the configured value', () => {
            stubSetting('Critical');
            expect(getSeverityThreshold()).to.equal('Critical');
        });

        it('falls back to High when the value is missing, unknown or not a string', () => {
            for (const bad of [undefined, 'banana', true, 42]) {
                sinon.restore();
                stubSetting(bad);
                expect(getSeverityThreshold()).to.equal('High');
            }
        });
    });
});
