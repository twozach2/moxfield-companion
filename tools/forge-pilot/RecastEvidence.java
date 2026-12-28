package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.game.Game;
import forge.game.event.GameEventPlayerDamaged;
import forge.game.event.GameEventSpellAbilityCast;
import forge.game.event.GameEventSpellRemovedFromStack;
import forge.game.event.GameEventSpellResolved;
import forge.game.player.Player;
import forge.game.spellability.SpellAbility;
import forge.game.zone.ZoneType;

import java.util.function.Consumer;

/** Track only the guided recast, separately from ordinary mana-loop evidence. */
final class RecastEvidence {
    private record Offer(int abilityId, int cardId, String recipeId, String card) {}

    private final Player player;
    private final Game game;
    private final Consumer<ComboPilot.Decision> trace;
    private Offer offer;
    private int stackAbilityId = -1;
    private int resolvedRecastId = -1;
    private int observedFreeCycleSpend = 1;
    private Offer payoff;
    private Player payoffTarget;
    private boolean payoffDamage;
    private int resolvedPayoffId = -1;

    RecastEvidence(Player player, Game game, Consumer<ComboPilot.Decision> trace) {
        this.player = player;
        this.game = game;
        this.trace = trace;
        game.subscribeToEvents(this);
    }

    void watch(String recipeId, SpellAbility spell) {
        var card = spell.getHostCard();
        offer = new Offer(spell.getId(), card.getId(), recipeId, card.getName());
        resolvedRecastId = -1;
    }

    boolean confirmCycle(int offeredId, int spent, boolean free) {
        if (resolvedRecastId != offeredId || spent < 1) return false;
        if (free) observedFreeCycleSpend = Math.max(observedFreeCycleSpend, spent);
        return true;
    }

    int freeCycleCapacity(int additionalSpent) {
        return Math.max(0, player.getZone(ZoneType.Library).size() - 1 - additionalSpent) / observedFreeCycleSpend;
    }

    void watchPayoff(String recipeId, LifeRecastPayoff.Shot shot) {
        var ability = shot.ability();
        var card = ability.getHostCard();
        payoff = new Offer(ability.getId(), card.getId(), recipeId, card.getName());
        payoffTarget = shot.target();
        payoffDamage = false;
        resolvedPayoffId = -1;
    }

    boolean payoffResolved(LifeRecastPayoff.Shot shot) {
        return resolvedPayoffId == shot.ability().getId();
    }

    @Subscribe public void onDamage(GameEventPlayerDamaged event) {
        var resolving = game.getStack().getResolvingAbility();
        if (payoff != null && resolving != null && resolving.getActivatingPlayer() == player
                && ManaLoopEvidence.matches(resolving, payoff.abilityId()) && !event.combat()
                && event.source().getId() == payoff.cardId() && event.target().getId() == payoffTarget.getId()
                && event.amount() > 0) payoffDamage = true;
    }

    @Subscribe public void onCast(GameEventSpellAbilityCast event) {
        if (offer == null || stackAbilityId >= 0 || event.si() == null || !event.sa().isSpell()) return;
        for (var entry : game.getStack()) {
            if (entry.getId() != event.si().getId()) continue;
            var spell = entry.getSpellAbility();
            if (spell.isCopied() || spell.getActivatingPlayer() != player
                    || spell.getHostCard().getId() != offer.cardId()
                    || (event.sa().getId() != offer.abilityId()
                        && !ManaLoopEvidence.matches(spell, offer.abilityId()))) return;
            stackAbilityId = spell.getId();
            report(ComboPilot.Kind.RECAST_ON_STACK);
            return;
        }
    }

    @Subscribe public void onResolved(GameEventSpellResolved event) {
        if (payoff != null) {
            var resolving = game.getStack().getResolvingAbility();
            if (resolving != null && resolving.getId() == event.spell().getId()
                    && resolving.getActivatingPlayer() == player && ManaLoopEvidence.matches(resolving, payoff.abilityId())) {
                if (!event.hasFizzled() && payoffDamage && payoffTarget.getLife() <= 0) {
                    resolvedPayoffId = payoff.abilityId();
                    trace.accept(new ComboPilot.Decision(payoff.recipeId(), ComboPilot.Kind.RECAST_PAYOFF_RESOLVED, payoff.card()));
                }
                payoff = null;
                payoffTarget = null;
            }
        }
        if (stackAbilityId < 0 || event.spell().getId() != stackAbilityId) return;
        if (event.hasFizzled()) {
            finish(ComboPilot.Kind.RECAST_FIZZLED);
            return;
        }
        boolean returned = player.getCardsIn(ZoneType.Battlefield).stream()
                .anyMatch(card -> card.getId() == offer.cardId() && card.getController() == player);
        if (returned) resolvedRecastId = offer.abilityId();
        finish(returned ? ComboPilot.Kind.RECAST_CYCLE_RESOLVED : ComboPilot.Kind.RECAST_RESOLVED_WITHOUT_RETURN);
    }

    @Subscribe public void onRemoved(GameEventSpellRemovedFromStack event) {
        // Normal cleanup also emits this event, but only after resolution has cleared the offer.
        if (stackAbilityId >= 0 && event.sa() != null && event.sa().getId() == stackAbilityId) {
            finish(ComboPilot.Kind.RECAST_REMOVED_FROM_STACK);
        }
    }

    void atPriority() {
        if (offer == null) return;
        var stack = game.getStack();
        if (stack.isFrozen() || stack.isResolving() || stack.hasSimultaneousStackEntries()) return;
        if (stackAbilityId >= 0) {
            for (var entry : stack) {
                if (entry.getSpellAbility().getId() == stackAbilityId) return;
            }
        }
        finishUnconfirmed();
    }

    void finishUnconfirmed() {
        if (offer == null) return;
        finish(stackAbilityId < 0 ? ComboPilot.Kind.RECAST_STACK_ENTRY_UNOBSERVED
                : ComboPilot.Kind.RECAST_RESOLUTION_UNOBSERVED);
    }

    private void finish(ComboPilot.Kind kind) {
        report(kind);
        offer = null;
        stackAbilityId = -1;
    }

    private void report(ComboPilot.Kind kind) {
        trace.accept(new ComboPilot.Decision(offer.recipeId(), kind, offer.card()));
    }
}
