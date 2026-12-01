const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const literal = require('../../js/core/literal.js');
const code = require('../../js/core/code.js');
const source = fs.readFileSync(require.resolve('../../Cert.js'), 'utf8');
function setup() {
    const buttons = ['single','multiple-response','multiple-select','code','mixed'].map(type => ({
        dataset: { promptType: type }, attributes: {},
        classList: { toggle() {} }, setAttribute(key,value) { this.attributes[key] = value; },
    }));
    const hint = {}, copy = {};
    const context = { window: { Quizer: { code } }, document: { getElementById(id) {
        return id === 'importCard' ? { querySelectorAll: () => buttons } : id === 'promptTypeHint' ? hint : copy;
    } } };
    vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf('const PROMPT_QUESTION_TYPE_CONFIG'), source.indexOf('let copyPromptResetTimer')), context);
    vm.runInContext(source.slice(source.indexOf('function normalizeImportedQuestion('), source.indexOf('function importManualSet(')), context);
    return { context, buttons, hint, copy };
}
function example(prompt) {
    return literal.parse(prompt.split('Example of the required output format:\n')[1].split('\n\nRules:')[0]);
}
test('mixed prompt contains three valid examples that the actual importer accepts', () => {
    const { context } = setup();
    const prompt = context.buildAiPromptTemplate('mixed');
    const questions = example(prompt);
    assert.deepEqual(questions.map(q => q.responseType), ['single','multiple-response','multiple-select']);
    assert.deepEqual(questions.map(q => q.number), [1,2,3]);
    questions.forEach((q,index) => {
        const imported = context.normalizeImportedQuestion(q,index);
        assert.equal(imported.maxSelections, imported.answer.length);
        assert.deepEqual(Object.keys(imported.answerDescriptions).sort(), [...imported.answer].sort());
    });
    assert.match(prompt, /distribute them as evenly as possible/);
    assert.match(prompt, /at least 3/);
    assert.match(prompt, /fewer than 3/);
    assert.match(prompt, /Select all that apply/);
    assert.match(prompt, /Choose exactly two/);
    assert.match(prompt, /Never use `mixed` as a question responseType/);
    assert.doesNotMatch(prompt, /undefined|responseType: `mixed`/);
});
test('existing single-format and code examples still import with their own rules', () => {
    const { context } = setup();
    for (const type of ['single','multiple-response','multiple-select','code']) {
        const questions = example(context.buildAiPromptTemplate(type));
        assert.equal(questions.length, 1);
        const q = context.normalizeImportedQuestion(questions[0],0);
        assert.equal(q.responseType, type === 'code' ? 'single' : type);
        if (type === 'code') { assert.equal(q.language, 'csharp'); assert.equal(q.challenge,'output'); assert.ok(q.code); }
    }
    assert.equal(context.buildAiPromptTemplate('unknown'),context.buildAiPromptTemplate('single'));
});
test('mixed selector updates the copied prompt label, hint and selected radio state', () => {
    const { context, buttons, hint, copy } = setup();
    context.selectPromptQuestionType('mixed');
    assert.equal(copy.textContent, 'Copy Mixed-Questions AI Prompt');
    assert.match(hint.textContent, /Single Answer, Multiple Response, and Multiple Select/);
    assert.equal(buttons.find(b => b.dataset.promptType === 'mixed').attributes['aria-checked'], 'true');
    assert.ok(buttons.filter(b => b.dataset.promptType !== 'mixed').every(b => b.attributes['aria-checked'] === 'false'));
    context.selectPromptQuestionType('single');
    assert.equal(copy.textContent, 'Copy Single-Answer AI Prompt');
});
test('copy action writes the currently selected mixed prompt to the clipboard', async () => {
    const { context, copy } = setup();
    let copied = '';
    context.window.isSecureContext = true;
    context.navigator = { clipboard: { writeText: async text => { copied = text; } } };
    context.setTimeout = () => 1;
    context.clearTimeout = () => {};
    vm.runInContext(source.slice(source.indexOf('let copyPromptResetTimer;'), source.indexOf('function escapeGeneratedTemplateContent(')), context);
    context.selectPromptQuestionType('mixed');
    await context.copyPromptTemplate();
    assert.equal(copied, context.buildAiPromptTemplate('mixed'));
    assert.equal(example(copied).length, 3);
    assert.equal(copy.textContent, 'Copied!');
});
