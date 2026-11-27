'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const pug = require('pug');

function statRow(user, processed, whitelisted, blacklisted, quarantined, released, deleted) {
    return {
        user,
        processed,
        whitelisted,
        blacklisted,
        quarantined,
        released,
        deleted,
        updated_at: '2026-11-27T12:00:00Z'
    };
}

function flush() {
    return new Promise(resolve => setImmediate(resolve));
}

function makeElement(id) {
    const handlers = {};
    const classes = new Set();
    return {
        id,
        style: {},
        value: id === 'top-users-select' ? '15' : '',
        textContent: '',
        innerHTML: '',
        handlers,
        classList: {
            toggle(name, force) {
                if (force) classes.add(name);
                else classes.delete(name);
            }
        },
        addEventListener(type, callback) {
            handlers[type] = callback;
        },
        click() {
            if (handlers.click) handlers.click({});
        }
    };
}

function createHarness(rows) {
    const elements = {};
    const charts = {};

    function getElement(id) {
        if (!elements[id]) elements[id] = makeElement(id);
        return elements[id];
    }

    function FakeChart(canvas, config) {
        this.canvas = canvas;
        this.config = config;
        this.data = config.data;
        this.options = config.options;
        this.update = function() {};
        this.destroy = function() {};
        charts[canvas.id] = this;
    }

    const context = {
        document: {
            addEventListener(type, callback) {
                if (type === 'DOMContentLoaded') context.__domReady = callback;
            },
            getElementById: getElement,
            createElement(tag) {
                return { tag, click() {}, href: '', download: '' };
            }
        },
        window: {},
        location: { reload() {} },
        setTimeout() {},
        clearTimeout() {},
        fetch(url) {
            if (url === '/userStats/api/stats') {
                return Promise.resolve({ json: () => Promise.resolve(rows) });
            }
            return Promise.resolve({ json: () => Promise.resolve({ success: true }) });
        },
        Chart: FakeChart,
        gridjs: {
            Grid: function() {
                this.render = function() { return this; };
                this.updateConfig = function() { return this; };
                this.forceRender = function() { return this; };
            },
            html: value => value
        },
        escHtml: value => String(value),
        navigator: { clipboard: { writeText: () => Promise.resolve() } },
        Blob: function() {},
        URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
        confirm: () => true,
        alert: () => {},
        console: { error() {}, log() {} },
        encodeURIComponent,
        decodeURIComponent
    };

    vm.createContext(context);

    const html = pug.renderFile(
        path.join(__dirname, '..', 'views', 'userStatsReport.pug'),
        { title: 'User Stats Report' }
    );
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(match => match[1]);
    const script = scripts.find(source => source.includes('top-users-select'));
    assert.ok(script, 'rendered page should include the user stats client script');

    vm.runInContext(script, context);
    context.__domReady();

    return { context, elements, charts, getElement };
}

async function openChart(rows, topN) {
    const harness = createHarness(rows);
    await flush();
    if (topN) harness.getElement('top-users-select').value = String(topN);
    harness.getElement('btn-view-chart').handlers.click();
    return harness;
}

const alice = () => statRow('alice', 40, 12, 8, 15, 3, 2);
const bob = () => statRow('bob', 10, 1, 2, 3, 4, 0);

test('clicking a user slice renders a pie breakdown of that user outcome types', async () => {
    const harness = await openChart([alice(), bob()]);
    const userChart = harness.charts['user-stats-chart'];

    assert.ok(userChart, 'user chart should be rendered');
    userChart.config.options.onClick({}, [{ index: 0 }], userChart);

    const detail = harness.charts['user-detail-chart'];
    assert.ok(detail, 'detail chart should be rendered');
    assert.equal(detail.config.type, 'pie');
    assert.deepEqual(Array.from(detail.data.labels), ['Whitelisted', 'Blacklisted', 'Quarantined', 'Released', 'Deleted']);
    assert.deepEqual(Array.from(detail.data.datasets[0].data), [12, 8, 15, 3, 2]);
    assert.match(harness.getElement('detail-title').textContent, /alice/);
    assert.match(harness.getElement('detail-title').textContent, /40 processed/);
    assert.equal(harness.getElement('detail-placeholder').style.display, 'none');
    assert.notEqual(harness.getElement('detail-chart-wrapper').style.display, 'none');
});

test('detail tooltip shows slice count and percentage of the user processed total', async () => {
    const harness = await openChart([alice(), bob()]);
    const userChart = harness.charts['user-stats-chart'];
    userChart.config.options.onClick({}, [{ index: 0 }], userChart);

    const detail = harness.charts['user-detail-chart'];
    const label = detail.config.options.plugins.tooltip.callbacks.label({
        dataIndex: 0,
        label: 'Whitelisted',
        parsed: 12,
        dataset: { data: detail.data.datasets[0].data }
    });

    assert.equal(label, 'Whitelisted: 12 (30.0% of 40 processed)');
});

test('clicking the aggregated Others slice does not select a user', async () => {
    const harness = await openChart([alice(), bob()], 1);
    const userChart = harness.charts['user-stats-chart'];

    assert.deepEqual(Array.from(userChart.data.labels), ['alice', 'Others']);
    userChart.config.options.onClick({}, [{ index: 1 }], userChart);

    assert.equal(harness.charts['user-detail-chart'], undefined);
    assert.match(harness.getElement('detail-title').textContent, /Select a user/);
});

test('filtering out the selected user clears the detail pane', async () => {
    const harness = await openChart([alice(), bob()]);
    const userChart = harness.charts['user-stats-chart'];
    userChart.config.options.onClick({}, [{ index: 0 }], userChart);

    assert.ok(harness.charts['user-detail-chart']);

    harness.getElement('custom-search').value = 'bob';
    harness.getElement('custom-search').handlers.input();

    assert.match(harness.getElement('detail-title').textContent, /Select a user/);
    assert.notEqual(harness.getElement('detail-placeholder').style.display, 'none');
});
