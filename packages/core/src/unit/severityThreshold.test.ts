import { expect } from 'chai';
import './mocks/vscode-mock';
import {
    meetsSeverityThreshold,
    filterBySeverity,
    filterPackageResultsBySeverity,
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

    describe('filterBySeverity', () => {
        it('keeps only items at or above the threshold', () => {
            const items = [{ severity: 'Critical' }, { severity: 'High' }, { severity: 'Medium' }, { severity: 'Low' }];
            expect(filterBySeverity(items, 'High', i => i.severity)).to.deep.equal(items.slice(0, 2));
        });
    });

    describe('filterPackageResultsBySeverity', () => {
        it('drops packages below the threshold, trims vulnerabilities, and keeps non-severity statuses', () => {
            const results = [
                { status: 'Critical', vulnerabilities: [{ severity: 'Critical' }, { severity: 'Low' }] },
                { status: 'Medium', vulnerabilities: [{ severity: 'Medium' }] },
                { status: 'Malicious', vulnerabilities: [] },
                { status: 'OK', vulnerabilities: [] },
            ];
            const out = filterPackageResultsBySeverity(results, 'High');
            expect(out.map(r => r.status)).to.deep.equal(['Critical', 'Malicious', 'OK']);
            expect(out[0].vulnerabilities).to.deep.equal([{ severity: 'Critical' }]);
        });
    });
});
