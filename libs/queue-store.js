'use strict';

/**
 * Plugin Queue recipes and run history, kept in the launcher's userData, plus the one place a recipe from the web
 * page is turned into something safe to send a client: rebuilt from known fields only, every value checked.
 */
const MAX_RECIPES = 100;
const MAX_HISTORY = 200;
const MAX_STEPS = 50;
const MAX_GOALS = 10;
const MAX_TEXT = 200;
const MAX_MINUTES = 24 * 60;
const STEP_KINDS = new Set(['PLUGIN', 'LOGIN', 'LOGOUT', 'BREAK', 'HOP', 'REPEAT']);
const WORLDS = new Set(['PROFILE', 'RANDOM_MEMBERS', 'RANDOM_F2P', 'SPECIFIC']);
const GOAL_KINDS = new Set(['SKILL_LEVEL', 'XP_GAINED', 'ITEM_COUNT', 'TIME']);
const WHERE = new Set(['INVENTORY', 'BANK', 'BOTH']);
const FINISHES = new Set(['LOG_OUT', 'STAY_IN', 'FALLBACK_PLUGIN', 'CLOSE_CLIENT']);
const SKILLS = new Set(['ATTACK', 'DEFENCE', 'STRENGTH', 'HITPOINTS', 'RANGED', 'PRAYER', 'MAGIC', 'COOKING', 'WOODCUTTING',
    'FLETCHING', 'FISHING', 'FIREMAKING', 'CRAFTING', 'SMITHING', 'MINING', 'HERBLORE', 'AGILITY', 'THIEVING', 'SLAYER',
    'FARMING', 'RUNECRAFT', 'HUNTER', 'CONSTRUCTION', 'SAILING']);
// what the client's script list hands out (client-manager's SCRIPT_ID)
const CLASS_NAME = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/;
const ID_FORMAT = /^[a-f0-9-]{36}$/;
const CONFIG_KEY = /^[A-Za-z0-9_.-]{1,100}$/;
const MAX_CONFIG = 100;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const int = (value, min, max) => (Number.isInteger(value) && value >= min && value <= max ? value : undefined);
const text = (value) => (typeof value === 'string' && value.length <= MAX_TEXT ? value : undefined);

class RecipeError extends Error {}

function fail(message) {
    throw new RecipeError(message);
}

function range(source, at) {
    const min = int(source.minMinutes, 1, MAX_MINUTES);
    const max = int(source.maxMinutes, 1, MAX_MINUTES);
    if (min === undefined || max === undefined || min > max) fail(`${at}times must be 1 to ${MAX_MINUTES} minutes, shortest first.`);
    return { minMinutes: min, maxMinutes: max };
}

function goal(raw, at) {
    if (!isObject(raw) || !GOAL_KINDS.has(raw.kind)) fail(`${at}unknown goal.`);
    switch (raw.kind) {
        case 'SKILL_LEVEL':
            if (!SKILLS.has(raw.skill) || int(raw.level, 2, 99) === undefined) fail(`${at}pick a skill and a level 2 to 99.`);
            return { kind: raw.kind, skill: raw.skill, level: raw.level };
        case 'XP_GAINED':
            if (!SKILLS.has(raw.skill) || int(raw.xp, 1, 200000000) === undefined) fail(`${at}pick a skill and XP 1 to 200,000,000.`);
            return { kind: raw.kind, skill: raw.skill, xp: raw.xp };
        case 'ITEM_COUNT': {
            if (int(raw.itemId, 1, 1000000) === undefined || int(raw.count, 1, 2147483647) === undefined || !WHERE.has(raw.where)) {
                fail(`${at}pick an item, a count and where to count it.`);
            }
            const out = { kind: raw.kind, itemId: raw.itemId, count: raw.count, where: raw.where };
            if (text(raw.itemName)) out.itemName = raw.itemName;
            return out;
        }
        default:
            return { kind: raw.kind, ...range(raw, at) };
    }
}

function config(raw, at) {
    if (raw === undefined || raw === null) return undefined;
    if (!isObject(raw)) fail(`${at}the settings could not be read.`);
    const out = {};
    const keys = Object.keys(raw);
    if (keys.length > MAX_CONFIG) fail(`${at}too many settings.`);
    for (const key of keys) {
        const value = raw[key];
        if (!CONFIG_KEY.test(key) || key === '__proto__') fail(`${at}a setting name is not valid.`);
        if (!(typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || text(value) !== undefined)) {
            fail(`${at}a setting value is not valid.`);
        }
        Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
    }
    return out;
}

function step(raw, index) {
    const at = `Step ${index + 1}: `;
    if (!isObject(raw) || !STEP_KINDS.has(raw.kind)) fail(`${at}unknown step.`);
    switch (raw.kind) {
        case 'PLUGIN': {
            if (typeof raw.className !== 'string' || raw.className.length > MAX_TEXT || !CLASS_NAME.test(raw.className)) fail(`${at}that is not a plugin.`);
            const goals = raw.goals === undefined || raw.goals === null ? [] : raw.goals;
            if (!Array.isArray(goals) || goals.length > MAX_GOALS) fail(`${at}at most ${MAX_GOALS} goals.`);
            const out = { kind: raw.kind, className: raw.className, goals: goals.map((g) => goal(g, at)) };
            if (text(raw.displayName)) out.displayName = raw.displayName;
            const settings = config(raw.config, at);
            if (settings) out.config = settings;
            return out;
        }
        case 'LOGIN':
        case 'HOP': {
            if (!WORLDS.has(raw.world) || (raw.kind === 'HOP' && raw.world === 'PROFILE')) fail(`${at}pick a world.`);
            const out = { kind: raw.kind, world: raw.world };
            if (raw.world === 'SPECIFIC') {
                if (int(raw.worldId, 300, 700) === undefined) fail(`${at}pick a world.`);
                out.worldId = raw.worldId;
            }
            if (raw.avoidCrowded === true) out.avoidCrowded = true;
            return out;
        }
        case 'LOGOUT':
            return { kind: raw.kind, waitOutOfCombat: raw.waitOutOfCombat !== false };
        case 'BREAK':
            return { kind: raw.kind, ...range(raw, at), offline: raw.offline !== false };
        default:
            if (int(raw.times, 1, 20) === undefined) fail(`${at}repeat 1 to 20 times.`);
            if (int(raw.fromStep, 0, index - 1) === undefined) fail(`${at}a repeat must go back to an earlier step.`);
            return { kind: raw.kind, fromStep: raw.fromStep, times: raw.times };
    }
}

/** A recipe rebuilt from known fields only: { recipe } or { error } (one plain sentence). */
function sanitizeRecipe(raw) {
    try {
        if (!isObject(raw)) fail('Send a recipe.');
        if (raw.name !== undefined && text(raw.name) === undefined) fail('The recipe name is too long.');
        if (!Array.isArray(raw.steps) || raw.steps.length === 0) fail('The queue has no steps.');
        if (raw.steps.length > MAX_STEPS) fail(`A queue can have at most ${MAX_STEPS} steps.`);
        const finish = isObject(raw.whenFinished) ? raw.whenFinished : { kind: 'LOG_OUT' };
        if (!FINISHES.has(finish.kind)) fail('Choose what happens when the queue finishes.');
        const whenFinished = { kind: finish.kind };
        if (finish.kind === 'FALLBACK_PLUGIN') {
            if (typeof finish.fallbackClassName !== 'string' || !CLASS_NAME.test(finish.fallbackClassName)) fail('The fallback plugin is not valid.');
            whenFinished.fallbackClassName = finish.fallbackClassName;
        }
        const recipe = {
            name: text(raw.name) || 'Queue',
            steps: raw.steps.map(step),
            whenFinished,
            freshRandomEachRun: raw.freshRandomEachRun !== false
        };
        if (typeof raw.id === 'string' && ID_FORMAT.test(raw.id)) recipe.id = raw.id;
        return { recipe };
    } catch (error) {
        if (error instanceof RecipeError) return { error: error.message };
        throw error;
    }
}

/** Plugin class names a recipe needs installed: its plugin steps and a fallback. */
function pluginsOf(recipe) {
    const names = recipe.steps.filter((s) => s.kind === 'PLUGIN').map((s) => s.className);
    if (recipe.whenFinished.kind === 'FALLBACK_PLUGIN') names.push(recipe.whenFinished.fallbackClassName);
    return [...new Set(names)];
}

/** The client's QueueJournal.fileName: letters, digits and "-" stay, anything else is _XX hex. */
function encodeProfile(profile) {
    const value = String(profile || '');
    let out = '';
    // by UTF-16 unit, like Java's chars: an emoji is two units on both sides
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        const c = value[i];
        out += code < 128 && /[A-Za-z0-9-]/.test(c) ? c : `_${code.toString(16).toUpperCase().padStart(2, '0')}`;
    }
    return out || '_';
}

/** The RuneLite profile a client runs on: the account's profile, or "default" when it has none. */
function clientProfile(profile) {
    return (typeof profile === 'string' && profile.trim()) || 'default';
}

function journalFile(home, profile) {
    return require('path').join(home, '.runelite', 'microbot-queue', `${encodeProfile(clientProfile(profile))}.json`);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The only extra environment a launch accepts: the queue run a relaunched client should carry on. */
function resumeEnv(extraEnv) {
    const id = isObject(extraEnv) ? extraEnv.MICROBOT_QUEUE_RESUME : undefined;
    return typeof id === 'string' && UUID.test(id) ? { MICROBOT_QUEUE_RESUME: id } : {};
}

function createQueueStore({ fs, path, crypto, file, historyFile, now = Date.now, log = null }) {
    // strict: a file that is there but can't be read (locked by antivirus or OneDrive, half written) throws, so a
    // save never writes over it with an empty list
    const read = (target, strict = false) => {
        try {
            const value = JSON.parse(fs.readFileSync(target, 'utf8'));
            if (Array.isArray(value)) return value;
            throw new Error('not a list');
        } catch (error) {
            if (error.code === 'ENOENT') return [];
            if (strict) throw error;
            if (log) log.warn(`Could not read ${path.basename(target)}: ${error.message}`);
            return [];
        }
    };
    // temp file then rename, so a crash mid-write never leaves half a file
    const write = (target, value) => {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        try {
            fs.writeFileSync(tmp, JSON.stringify(value));
            fs.renameSync(tmp, target);
        } finally {
            fs.rmSync(tmp, { force: true });
        }
    };

    const listRecipes = () => read(file).map((raw) => sanitizeRecipe(raw).recipe).filter((r) => r && r.id);

    function saveRecipe(raw) {
        const cleaned = sanitizeRecipe(raw);
        if (cleaned.error) return { ok: false, error: cleaned.error };
        const recipe = { ...cleaned.recipe, id: cleaned.recipe.id || crypto.randomUUID() };
        let stored;
        try {
            stored = read(file, true);
        } catch (error) {
            if (log) log.warn(`Recipe not saved, ${path.basename(file)} could not be read: ${error.message}`);
            return { ok: false, error: 'Saved recipes could not be read just now, so nothing was changed. Try again in a moment.' };
        }
        // entries today's rules reject stay in the file untouched; only the list handed out filters them
        const others = stored.filter((r) => !(r && r.id === recipe.id));
        if (others.length >= MAX_RECIPES) return { ok: false, error: `At most ${MAX_RECIPES} saved recipes.` };
        write(file, [...others, recipe]);
        return { ok: true, recipe };
    }

    function deleteRecipe(id) {
        const all = read(file, true);
        const kept = all.filter((r) => !(r && r.id === id));
        if (kept.length === all.length) return false;
        write(file, kept);
        return true;
    }

    const listHistory = () => read(historyFile);

    function addHistory(entry) {
        let existing;
        try {
            existing = read(historyFile, true);
        } catch (error) {
            if (log) log.warn(`History entry not saved, ${path.basename(historyFile)} could not be read: ${error.message}`);
            return;
        }
        // one entry per run, even across launcher restarts
        if (typeof entry.runId === 'string' && existing.some((saved) => saved.runId === entry.runId)) return;
        const clean = {
            runId: text(entry.runId),
            account: text(entry.account),
            recipeName: text(entry.recipeName),
            result: text(entry.result),
            failure: text(entry.failure),
            endedAt: now()
        };
        write(historyFile, [clean, ...existing].slice(0, MAX_HISTORY));
    }

    return { listRecipes, saveRecipe, deleteRecipe, listHistory, addHistory };
}

module.exports = createQueueStore;
module.exports.sanitizeRecipe = sanitizeRecipe;
module.exports.pluginsOf = pluginsOf;
module.exports.encodeProfile = encodeProfile;
module.exports.journalFile = journalFile;
module.exports.resumeEnv = resumeEnv;
