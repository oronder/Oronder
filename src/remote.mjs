import {socket} from './module.mjs'
import {Logger} from './util.mjs'
import {ID_MAP, MODULE_ID} from './constants.mjs'
import {actor_to_discord_ids} from './sync.mjs'

/**
 * Changes to a character asked for from Discord: hit points, conditions,
 * rests, using an item and ending a turn.
 *
 * Nothing here runs with more permission than the Foundry user whose client
 * receives it. On connecting, each client tells the server who it is
 * (say_hello), the server sends an action only to a client whose user may
 * edit the character, and the client checks again before touching anything.
 * With nobody suitable logged in, the action is refused.
 */

const HP_PATHS = {CoC7: 'system.attribs.hp'}

export const hp_path = () => HP_PATHS[game.system.id] ?? 'system.attributes.hp'

/**
 * @param {Actor} actor
 * @returns {{value: number, max: number, temp: number}}
 */
export function read_hp(actor) {
    const hp = foundry.utils.getProperty(actor, hp_path()) ?? {}
    return {
        value: Number(hp.value) || 0,
        max: Number(hp.effectiveMax ?? hp.max) || 0,
        temp: Number(hp.temp) || 0
    }
}

const status_name = status => game.i18n.localize(status.name ?? status.id)

/**
 * Tell the server which Foundry user this connection belongs to, so it can
 * route an action to a client that is allowed to carry it out, and which
 * conditions this world has, for the /condition autocomplete.
 */
export function say_hello() {
    socket.emit('hello', {
        user_id: game.user.id,
        role: game.user.role,
        discord_id: game.settings.get(MODULE_ID, ID_MAP)[game.user.id] ?? null,
        system: game.system.id,
        statuses: CONFIG.statusEffects
            .filter(s => s.id)
            .map(s => ({id: s.id, name: status_name(s)}))
    })
}

/**
 * Run fn, collecting the error notifications the system raises meanwhile.
 * dnd5e reports "no spell slots left" and the like that way and then just
 * returns nothing, which is no use to someone waiting in Discord.
 */
async function collecting_errors(fn) {
    const errors = []
    const original = ui.notifications.error
    ui.notifications.error = function (message, options) {
        try {
            errors.push(
                options?.format
                    ? game.i18n.format(message, options.format)
                    : options?.localize
                      ? game.i18n.localize(message)
                      : String(message)
            )
        } catch {
            // Reporting the reason must never break the notification itself.
        }
        return original.apply(this, arguments)
    }
    try {
        return [await fn(), errors]
    } finally {
        ui.notifications.error = original
    }
}

async function change_hp(actor, data) {
    const amount = Math.floor(Number(data.amount))
    if (!(amount > 0)) return {error: 'The amount must be a positive number.'}

    const before = read_hp(actor)

    if (game.system.id === 'dnd5e') {
        if (data.mode === 'temp') await actor.applyTempHP(amount)
        else await actor.applyDamage(data.mode === 'heal' ? -amount : amount)
    } else {
        const path = hp_path()
        const has_temp =
            foundry.utils.getProperty(actor, `${path}.temp`) !== undefined
        if (data.mode === 'temp') {
            if (!has_temp) {
                return {error: 'This system has no temporary hit points.'}
            }
            // Temporary hit points don't stack; the larger amount stands.
            if (amount > before.temp) {
                await actor.update({[`${path}.temp`]: amount})
            }
        } else if (data.mode === 'heal') {
            await actor.update({
                [`${path}.value`]: Math.min(before.max, before.value + amount)
            })
        } else {
            const absorbed = Math.min(before.temp, amount)
            const update = {
                [`${path}.value`]: Math.max(
                    0,
                    before.value - (amount - absorbed)
                )
            }
            if (has_temp) update[`${path}.temp`] = before.temp - absorbed
            await actor.update(update)
        }
    }

    return {before, hp: read_hp(actor)}
}

async function rest(actor, data) {
    if (game.system.id !== 'dnd5e') {
        return {error: 'Resting from Discord is only available for dnd5e.'}
    }
    const before = read_hp(actor)

    let hit_dice = 0
    if (data.kind === 'short') {
        const wanted = Math.min(Math.floor(Number(data.hit_dice)) || 0, 30)
        for (; hit_dice < wanted; hit_dice++) {
            // Null once no hit dice are left.
            if (!(await actor.rollHitDie({}, {configure: false}))) break
        }
    }

    const result =
        data.kind === 'long'
            ? await actor.longRest({dialog: false})
            : await actor.shortRest({dialog: false})
    if (!result) return {error: 'Foundry did not complete the rest.'}

    return {before, hp: read_hp(actor), hit_dice}
}

async function set_condition(actor, data) {
    const status = CONFIG.statusEffects.find(s => s.id === data.status_id)
    if (!status) return {error: 'That condition does not exist in this world.'}

    const active = Boolean(data.active)
    // dnd5e counts levels for some conditions (exhaustion) and reads `levels`
    // rather than `active` for those, so removing has to be a negative level.
    await actor.toggleStatusEffect(status.id, {
        active,
        levels: active ? 1 : -1
    })

    return {
        condition: status_name(status),
        statuses: active_statuses(actor)
    }
}

/**
 * @param {Actor} actor
 * @returns {string[]} names of the conditions on the actor
 */
export function active_statuses(actor) {
    return CONFIG.statusEffects
        .filter(s => actor.statuses?.has(s.id) || actor.hasCondition?.(s.id))
        .map(status_name)
}

async function use_item(actor, data) {
    if (game.system.id !== 'dnd5e') {
        return {error: 'Using items from Discord is only available for dnd5e.'}
    }
    const item = actor.items.get(data.item_id)
    if (!item) return {error: game.i18n.localize('oronder.Item-Not-Found')}

    const activity = item.system.activities?.find(a => a.canUse)
    if (!activity) {
        // Nothing to activate: show the item's card in chat, as clicking it
        // on the sheet would.
        await item.displayCard()
        return {name: item.name}
    }

    const slots = () =>
        Object.fromEntries(
            Object.entries(actor.system.spells ?? {}).map(([k, s]) => [
                k,
                {value: s.value ?? 0, max: s.max ?? 0, level: s.level}
            ])
        )
    const slots_before = slots()
    const was_concentrating = actor.statuses.has('concentrating')

    const usage = {
        // Placing a template needs someone at the canvas, and the follow-up
        // attack dialog would open on whichever client runs this.
        create: {measuredTemplate: false},
        subsequentActions: false
    }
    if (item.type === 'spell' && data.spell_level) {
        usage.spell = {slot: `spell${data.spell_level}`}
    }

    const [results, errors] = await collecting_errors(() =>
        activity.use(usage, {configure: false}, {})
    )
    if (!results) {
        return {
            error:
                errors.join(' ') ||
                `${item.name} could not be used. Are there uses or spell slots left?`
        }
    }

    const out = {name: item.name}

    const spent = Object.entries(slots()).find(
        ([k, s]) => s.value < (slots_before[k]?.value ?? 0)
    )
    if (spent) {
        const [key, slot] = spent
        out.slot = {
            label: key === 'pact' ? 'Pact' : `Level ${slot.level ?? key}`,
            value: slot.value,
            max: slot.max
        }
    }

    const uses = actor.items.get(item.id)?.system.uses
    if (uses?.max) out.uses = {value: uses.value, max: uses.max}
    if (!actor.items.has(item.id)) out.destroyed = true

    if (!was_concentrating && actor.statuses.has('concentrating')) {
        out.concentrating = true
    }
    return out
}

async function end_turn(actor, data) {
    const combat = game.combat
    if (!combat?.started) return {error: 'No combat is running.'}

    if (!data.gm && combat.combatant?.actorId !== actor.id) {
        return {error: `It is not ${actor.name}'s turn.`}
    }
    await combat.nextTurn()

    const next = game.combat?.combatant
    return {
        next: next && !next.hidden && !next.token?.hidden ? next.name : null
    }
}

const ACTIONS = {
    hp: change_hp,
    rest,
    condition: set_condition,
    use: use_item,
    end_turn
}

async function act(data) {
    const action = ACTIONS[data.type]
    if (!action) {
        return {error: 'Update the Oronder module to use this command.'}
    }

    const actor = game.actors.get(data.actor_id)
    if (!actor) return {error: game.i18n.localize('oronder.Actor-Not-Found')}

    // The server only sends an action to a client it believes may carry it
    // out. Both sides of that are checked again here, against Foundry's own
    // ownership rather than what was last synced.
    if (!actor.isOwner) {
        return {error: `${game.user.name} may not edit ${actor.name}.`}
    }
    if (
        !data.gm &&
        !actor_to_discord_ids(actor).includes(String(data.discord_id))
    ) {
        return {error: `You do not own ${actor.name} in Foundry.`}
    }

    return action(actor, data)
}

export function set_remote_hooks() {
    socket.on('connect', say_hello)
    if (socket.connected) say_hello()

    socket.on('act', async (data, callback) => {
        let out
        try {
            out = await act(data)
        } catch (e) {
            Logger.error(`${data?.type}: ${e?.message ?? e}`, {ui: false})
            out = {error: String(e?.message ?? e)}
        }
        callback(out)
    })
}
