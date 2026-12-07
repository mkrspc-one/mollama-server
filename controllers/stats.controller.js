import mongoose from 'mongoose';
import {asyncHandler} from '../middleware/app.middleware.js';
import {RIGHTS, hasRight} from '../config/rights.js';

// Stats: every kind of data an app keeps over time, described once and served by one endpoint.
//
// A domain describes a stat where its data lives (see the definitions at the foot of each controller):
//
//   defineStat({
//       id: 'users.signups',            // what a page asks for
//       label: 'Sign-ups',              // how it is named on screen
//       about: 'New accounts a day.',   // one line under the chart
//       model: () => User,              // the collection, given late so models load in any order
//       at: 'createdAt',                // the date each record counts on
//       owner: null,                    // the field holding whose record it is; null when it belongs to nobody
//       access: 'admin',                // 'own' (a person's own records), 'admin' (everyone's, admins only), 'both'
//       match: {},                      // optional: which records count (an object, or a function of the request)
//       before: [],                     // optional: pipeline stages run first, to unwind or reshape records
//       measures: {count: {count: true}, total: {sum: 'amount'}, mean: {avg: 'ms'},
//                  errors: {count: true, when: {$gte: ['$statusCode', 500]}}},
//       groups: {role: 'roles'},        // optional: what it can be split by (?by=role)
//       unit: '',                       // written with every value
//       chart: 'line'                   // the Chart kind that suits it
//   });
//
// GET /stats/series           the stats the caller may see
// GET /stats/series/:id       ?days=30 (1 to 365) &every=hour|day|week|month &by=<group> &scope=mine|all
//
// The answer is rows a Chart draws as they are: one row a moment with a column for each measure, or with ?by a
// column for each group (its first measure), every moment present and empty ones zero.
const stats = new Map();
const DAY_MS = 24 * 60 * 60 * 1000;
const EVERY = {
    hour: {unit: 'hour', format: '%Y-%m-%dT%H:00', ms: 60 * 60 * 1000, most: 14},
    day: {unit: 'day', format: '%Y-%m-%d', ms: DAY_MS, most: 365},
    week: {unit: 'week', format: '%G-W%V', ms: 7 * DAY_MS, most: 365},
    month: {unit: 'month', format: '%Y-%m', ms: 30 * DAY_MS, most: 365}
};
const MOST_GROUPS = 8;

export const defineStat = (stat) => {
    for (const need of ['id', 'label', 'model', 'at', 'measures']) {
        if (!stat?.[need]) throw new Error(`A stat needs ${need}.`);
    }
    if (stat.access !== 'admin' && !stat.owner) throw new Error(`The stat ${stat.id} is a person's own, so it needs an owner field.`);
    stats.set(stat.id, {access: 'own', groups: {}, before: [], unit: '', chart: 'line', about: '', ...stat});
    return stat;
};
export const definedStats = () => [...stats.values()];
// For tests: forget a stat defined for one.
export const forgetStat = (id) => stats.delete(id);

const isAdmin = (req) => hasRight(req.user?.roles || [], RIGHTS.MANAGE_ALL_USERS);
const maySee = (stat, req) => stat.access !== 'admin' || isAdmin(req);
const present = (stat) => ({
    id: stat.id, label: stat.label, about: stat.about, unit: stat.unit, chart: stat.chart, access: stat.access,
    measures: Object.keys(stat.measures), groups: Object.keys(stat.groups)
});
// A measure may count only some records: when is a Mongo expression, such as {$gte: ['$statusCode', 500]}.
const accumulator = (measure) => (measure.count ? {$sum: measure.when ? {$cond: [measure.when, 1, 0]} : 1}
    : measure.sum ? {$sum: {$ifNull: [`$${measure.sum}`, 0]}}
        : measure.avg ? {$avg: `$${measure.avg}`}
            : measure.max ? {$max: `$${measure.max}`}
                : measure.min ? {$min: `$${measure.min}`} : {$sum: 1});

// The label of the bucket a date falls in, as Mongo's $dateToString writes it for the same format (UTC).
const bucketOf = (date, every) => {
    const iso = new Date(date).toISOString();
    if (every === 'hour') return `${iso.slice(0, 13)}:00`;
    if (every === 'month') return iso.slice(0, 7);
    if (every === 'day') return iso.slice(0, 10);
    const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    const weekday = day.getUTCDay() || 7;
    day.setUTCDate(day.getUTCDate() + 4 - weekday);
    const week = Math.ceil(((day - Date.UTC(day.getUTCFullYear(), 0, 1)) / DAY_MS + 1) / 7);
    return `${day.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
};
const bucketsBetween = (from, to, every) => {
    const seen = new Set();
    const step = every === 'hour' ? EVERY.hour.ms : DAY_MS;
    for (let time = from.getTime(); time <= to.getTime(); time += step) seen.add(bucketOf(new Date(time), every));
    seen.add(bucketOf(to, every));
    return [...seen];
};

// One stat as rows, for a request's own reader or, with all, for everyone. Used by the endpoint and by a domain's own
// code that wants the same figures (a dashboard endpoint, an email).
export const readStat = async (id, {userId = null, all = false, days = 30, every = 'day', by = null, now = new Date(), req = null} = {}) => {
    const stat = stats.get(id);
    if (!stat) return null;
    const pace = EVERY[every] || EVERY.day;
    const span = Math.min(pace.most, Math.max(1, Math.round(Number(days) || 30)));
    const from = new Date(now.getTime() - span * DAY_MS);
    const group = by && stat.groups[by] ? stat.groups[by] : null;
    const names = Object.keys(stat.measures);
    const match = {
        ...(typeof stat.match === 'function' ? stat.match(req) : stat.match || {}),
        ...(all || !stat.owner ? {} : {[stat.owner]: mongoose.isValidObjectId(userId) ? new mongoose.Types.ObjectId(String(userId)) : userId})
    };
    const found = await stat.model().aggregate([
        {$match: {...match, ...(stat.before.length ? {} : {[stat.at]: {$gte: from, $lte: now}})}},
        ...stat.before,
        ...(stat.before.length ? [{$match: {[stat.at]: {$gte: from, $lte: now}}}] : []),
        {$group: {
            _id: {at: {$dateToString: {format: pace.format, date: `$${stat.at}`}}, ...(group ? {key: `$${group}`} : {})},
            ...Object.fromEntries(names.map((name) => [name, accumulator(stat.measures[name])]))
        }}
    ]);
    const moments = bucketsBetween(from, now, every in EVERY ? every : 'day');
    const round = (value) => Math.round((Number(value) || 0) * 100) / 100;
    if (!group) {
        const byMoment = new Map(found.map((entry) => [entry._id.at, entry]));
        return {
            stat: present(stat), every: every in EVERY ? every : 'day', days: span, by: null, keys: names,
            rows: moments.map((at) => ({at, ...Object.fromEntries(names.map((name) => [name, round(byMoment.get(at)?.[name])]))})),
            totals: Object.fromEntries(names.map((name) => [name, round(stat.measures[name].avg
                ? found.reduce((sum, entry) => sum + (entry[name] || 0), 0) / (found.length || 1)
                : found.reduce((sum, entry) => sum + (entry[name] || 0), 0))]))
        };
    }
    // Split by a group: its first measure, the largest groups kept and the rest added together as Other.
    const first = names[0];
    const sizes = new Map();
    for (const entry of found) {
        const keys = Array.isArray(entry._id.key) ? entry._id.key : [entry._id.key];
        for (const key of keys) sizes.set(String(key ?? 'none'), (sizes.get(String(key ?? 'none')) || 0) + (entry[first] || 0));
    }
    const ranked = [...sizes.entries()].sort((a, b) => b[1] - a[1]);
    const kept = ranked.slice(0, ranked.length > MOST_GROUPS ? MOST_GROUPS - 1 : MOST_GROUPS).map(([key]) => key);
    const keys = ranked.length > kept.length ? [...kept, 'Other'] : kept;
    const table = new Map(moments.map((at) => [at, Object.fromEntries(keys.map((key) => [key, 0]))]));
    for (const entry of found) {
        const row = table.get(entry._id.at);
        if (!row) continue;
        for (const key of Array.isArray(entry._id.key) ? entry._id.key : [entry._id.key]) {
            const name = kept.includes(String(key ?? 'none')) ? String(key ?? 'none') : 'Other';
            row[name] = round(row[name] + (entry[first] || 0));
        }
    }
    return {
        stat: present(stat), every: every in EVERY ? every : 'day', days: span, by, keys,
        rows: moments.map((at) => ({at, ...table.get(at)})),
        totals: Object.fromEntries(keys.map((key) => [key, round(key === 'Other' ? ranked.slice(kept.length).reduce((sum, [, size]) => sum + size, 0) : sizes.get(key))]))
    };
};

export const listStats = asyncHandler(async (req, res) => {
    res.status(200).json({success: true, stats: definedStats().filter((stat) => maySee(stat, req)).map(present), all: isAdmin(req)});
});

export const getStat = asyncHandler(async (req, res) => {
    const stat = stats.get(req.params.id);
    if (!stat || !maySee(stat, req)) return res.status(404).json({success: false, message: 'There is no stat by that name.'});
    const wantsAll = req.query.scope === 'all' || stat.access === 'admin';
    if (wantsAll && !isAdmin(req)) return res.status(403).json({success: false, message: 'Only an admin sees everyone\'s figures.'});
    if (!wantsAll && !stat.owner) return res.status(400).json({success: false, message: 'This stat is not kept by person.'});
    if (req.query.by && !stat.groups[req.query.by]) return res.status(400).json({success: false, message: `This stat cannot be split by ${String(req.query.by).slice(0, 40)}. It can be split by: ${Object.keys(stat.groups).join(', ') || 'nothing'}.`});
    const answer = await readStat(stat.id, {userId: req.user.id, all: wantsAll, days: req.query.days, every: req.query.every, by: req.query.by || null, req});
    res.status(200).json({success: true, ...answer, scope: wantsAll ? 'all' : 'mine'});
});
