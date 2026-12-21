package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.game.ability.AbilityKey;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.event.GameEventSpellResolved;
import forge.game.phase.PhaseType;
import forge.game.spellability.SpellAbility;
import forge.game.trigger.TriggerType;
import forge.game.trigger.WrappedAbility;

import java.util.Set;

/** Grow the combat-token pool with observed Echoes mana, then allow native attacks. */
final class TokenManaLine implements ComboLine {
    private final ComboPlan plan;
    private ComboPilot observer;
    private int turn = -1, attempts, before, manaBefore;
    private int leader = -1, echo = -1;
    private boolean pending, stopped, deployed;

    TokenManaLine(ComboPlan plan) { this.plan = plan; }
    @Override public ComboPlan plan() { return plan; }
    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        return ability.isSpell() ? ComboPilot.Kind.NATIVE_DEPLOY : ComboPilot.Kind.NATIVE_OFFER;
    }
    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        var game = p.getGame();
        var phases = game.getPhaseHandler();
        if (turn != phases.getTurn()) {
            turn = phases.getTurn();
            attempts = 0;
            pending = stopped = deployed = false;
        }
        if (phases.getPlayerTurn() != p || phases.getPhase() != PhaseType.MAIN1 || stopped
                || game.getStack().isFrozen() || game.getStack().hasSimultaneousStackEntries() || !game.getStack().isEmpty()) return null;
        var board = ManaLoopPilot.battlefield(p);
        var source = board.get(plan.pieces().get(0).name());
        var engine = board.get(plan.pieces().get(1).name());
        if (source == null) return null;
        if (engine == null && !deployed) {
            var spell = pilot.castableFromHand(plan.pieces().get(1).name());
            if (spell == null || !echoes(spell.getHostCard()) || !spell.getPayCosts().isOnlyManaCost()) return null;
            deployed = true;
            return spell;
        }
        if (engine == null || !echoes(engine)) return null;
        var budget = ManaBudget.pool(p);
        if (budget == null) return null;
        int mana = budget.units().get(ManaBudget.COLORLESS);
        long tokens = p.getCreaturesInPlay().stream().filter(c -> c.getController() == p && !c.isPhasedOut() && cadet(c)).count();
        if (pending) {
            pending = false;
            if (tokens != before + 1 || mana <= manaBefore) {
                stopped = true;
                return null;
            }
            pilot.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PROGRESS, source.getName());
        }
        long peers = p.getCreaturesInPlay().stream().filter(c -> c.getController() == p && !c.isPhasedOut()
                && (c.getType().hasCreatureType("Wizard") || c.getType().hasCreatureType("Soldier"))).count();
        int goal = p.getOpponents().stream().filter(o -> !o.hasLost()).mapToInt(o -> o.getLife()).max().orElse(0);
        if (attempts >= 12 || goal <= 0 || tokens >= goal || peers < 4) return null;
        var original = ManaLoopPilot.find(source, ApiType.Token);
        var haste = original == null ? null : original.getSubAbility();
        if (haste == null || original.usesTargeting() || !"cadet".equals(original.getParam("TokenScript"))
                || !"You".equals(original.getParam("TokenOwner")) || haste.getApi() != ApiType.PumpAll
                || !"Creature.YouCtrl".equals(haste.getParam("ValidCards")) || !"Haste".equals(haste.getParam("KW"))
                || haste.getSubAbility() != null) return null;
        var ability = original.copy(p);
        var price = ManaLoopPilot.ordinaryPrice(ability, p, false);
        if (price == null || price.generic() != 4 || !price.exact().isEmpty() || !pilot.canPay(ability)) return null;
        if (observer == null) {
            observer = pilot;
            game.subscribeToEvents(this);
        }
        attempts++;
        before = (int) tokens;
        manaBefore = Math.max(0, mana - 4);
        leader = source.getId();
        echo = engine.getId();
        pending = true;
        return ability;
    }

    @Override public Boolean confirmTrigger(ComboPilot pilot, WrappedAbility ability) {
        return pending && ability.getHostCard().getId() == echo && ability.getApi() == ApiType.Mana
                && ability.getDecider() == pilot.getPlayer() && "C".equals(ability.getParam("Produced"))
                && echoes(ability.getHostCard()) && ability.getTriggeringObject(AbilityKey.Card) instanceof Card c
                && cadet(c) && c.getController() == pilot.getPlayer() ? Boolean.TRUE : null;
    }

    @Subscribe public void attackTriggerResolved(GameEventSpellResolved event) {
        var p = observer.getPlayer();
        var resolving = p.getGame().getStack().getResolvingAbility();
        if (!event.hasFizzled() && resolving != null && event.spell().getId() == resolving.getId() && resolving.isTrigger()
                && resolving.getActivatingPlayer() == p && resolving.getHostCard().getId() == leader
                && resolving.getApi() == ApiType.DealDamage && "TriggeredAttackerLKICopy".equals(resolving.getParam("DamageSource"))
                && "Player.Opponent".equals(resolving.getParam("Defined"))
                && forge.game.ability.AbilityUtils.getDefinedCards(resolving.getHostCard(), "TriggeredAttackerLKICopy", resolving)
                        .stream().anyMatch(TokenManaLine::cadet)) {
            observer.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PAYOFF_RESOLVED, plan.pieces().get(0).name());
        }
    }

    private static boolean echoes(Card card) {
        return card.getTriggers().stream().anyMatch(t -> {
            var sa = t.getOverridingAbility();
            return !t.isSuppressed() && t.getMode() == TriggerType.ChangesZone && "Creature".equals(t.getParam("ValidCard"))
                    && "Battlefield".equals(t.getParam("Destination")) && sa != null && sa.getApi() == ApiType.Mana
                    && "C".equals(sa.getParam("Produced")) && "You".equals(sa.getParam("Defined"))
                    && "Count$Valid Creature.YouCtrl+sharesCreatureTypeWith TriggeredCard".equals(card.getSVar(sa.getParam("Amount")));
        });
    }
    private static boolean cadet(Card card) { return card.isToken() && Set.of("Cadet", "Cadet Token").contains(card.getName()); }
}
