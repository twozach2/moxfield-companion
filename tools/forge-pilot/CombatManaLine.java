package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.event.GameEventSpellResolved;
import forge.game.phase.PhaseType;
import forge.game.spellability.SpellAbility;
import forge.game.trigger.TriggerType;

import java.util.List;
import java.util.Set;

/** Spend mana after a verified equipped combat hit, not on a speculative extra combat. */
final class CombatManaLine implements ComboLine {
    private final ComboPlan plan;
    private final Set<String> deployments = new java.util.HashSet<>();
    private ComboPilot observer;
    private int turn = -1;
    private int usedCombat = -1;
    private int verifiedCombat = -1;
    private int pending = -1;
    private int count;
    private int weapon = -1;

    CombatManaLine(ComboPlan plan) { this.plan = plan; }
    @Override public ComboPlan plan() { return plan; }

    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        return ability.isSpell() || ability.getApi() == ApiType.Attach ? ComboPilot.Kind.NATIVE_DEPLOY : ComboPilot.Kind.NATIVE_OFFER;
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        var game = p.getGame();
        var phases = game.getPhaseHandler();
        var stack = game.getStack();
        if (turn != phases.getTurn()) {
            turn = phases.getTurn();
            pending = usedCombat = verifiedCombat = -1;
            count = 0;
            deployments.clear();
        }
        if (phases.getPlayerTurn() != p || stack.isFrozen() || stack.hasSimultaneousStackEntries() || !stack.isEmpty()) return null;
        var board = ManaLoopPilot.battlefield(p);
        var sword = board.get(name(0));
        var assault = board.get(name(1));
        if (sword != null && correctWeapon(sword)) {
            weapon = sword.getId();
            if (observer == null) {
                observer = pilot;
                game.subscribeToEvents(this);
            }
        }
        if (!pilot.isOwnMain()) return null;
        if (sword == null || assault == null) {
            var hand = ManaLoopAssembly.hand(p);
            if (plan.pieces().stream().anyMatch(piece -> !board.containsKey(piece.name()) && !hand.containsKey(piece.name()))) return null;
            for (var piece : plan.pieces()) {
                if (board.containsKey(piece.name()) || deployments.contains(piece.name())) continue;
                var spell = pilot.castableFromHand(hand.get(piece.name()), null);
                if (spell == null || !spell.getPayCosts().isOnlyManaCost()) return null;
                deployments.add(piece.name());
                return spell;
            }
            return null;
        }
        if (!correctWeapon(sword) || count >= 8) return null;
        var equipped = sword.getEquipping();
        if (equipped == null && phases.getPhase() == PhaseType.MAIN1 && deployments.add("equip")) {
            var original = ManaLoopPilot.find(sword, ApiType.Attach);
            if (original == null || !original.usesTargeting() || original.getSubAbility() != null) return null;
            var attach = original.copy(p);
            for (var target : p.getCreaturesInPlay()) {
                if (target.isSick() || target.isTapped() || !attach.canTarget(target)) continue;
                attach.getTargets().add(target);
                if (attach.isTargetNumberValid() && attach.canPlay() && attach.checkRestrictions(sword, p)
                        && pilot.canPay(attach)) return attach;
                attach.resetTargets();
            }
            return null;
        }
        int combat = phases.getNumCombat();
        if (equipped == null || equipped.getController() != p || equipped.isPhasedOut() || equipped.isSick()
                || phases.getPhase() != PhaseType.MAIN2 || verifiedCombat != combat || usedCombat == combat) return null;
        var original = ManaLoopPilot.find(assault, ApiType.UntapAll);
        var added = original == null ? null : original.getSubAbility();
        if (added == null || added.getApi() != ApiType.AddPhase || added.getSubAbility() != null
                || !"Creature.YouCtrl".equals(original.getParam("ValidCards"))
                || !"True".equals(original.getParam("SorcerySpeed")) || !"Combat".equals(added.getParam("ExtraPhase"))
                || !"Main2".equals(added.getParam("FollowedBy"))) return null;
        var action = original.copy(p);
        var price = ManaLoopPilot.ordinaryPrice(action, p, false);
        if (price == null || price.generic() != 3 || !price.exact().equals(ManaBudget.produced("R R")) || !pilot.canPay(action)) return null;
        usedCombat = combat;
        pending = action.getId();
        count++;
        return action;
    }

    @Subscribe public void resolved(GameEventSpellResolved event) {
        var p = observer.getPlayer();
        var game = p.getGame();
        var phases = game.getPhaseHandler();
        var resolving = game.getStack().getResolvingAbility();
        if (event.hasFizzled() || resolving == null || resolving.getActivatingPlayer() != p
                || resolving.getId() != event.spell().getId() || phases.getPlayerTurn() != p) return;
        if (resolving.isTrigger() && resolving.getHostCard().getId() == weapon && resolving.getApi() == ApiType.Discard
                && correctWeapon(resolving.getHostCard())) {
            verifiedCombat = phases.getNumCombat();
        } else if (ManaLoopEvidence.matches(resolving, pending)
                && phases.hasExtraPhaseAfter(PhaseType.MAIN2, PhaseType.COMBAT_BEGIN)) {
            observer.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PAYOFF_RESOLVED, name(1));
        }
    }

    private static boolean correctWeapon(Card c) {
        return c.getTriggers().stream().anyMatch(t -> {
            var effect = t.getOverridingAbility();
            var untap = effect == null ? null : effect.getSubAbility();
            return !t.isSuppressed() && t.getMode() == TriggerType.DamageDone && "True".equals(t.getParam("CombatDamage"))
                    && "Creature.EquippedBy".equals(t.getParam("ValidSource")) && "Player".equals(t.getParam("ValidTarget"))
                    && effect != null && effect.getApi() == ApiType.Discard && untap != null && untap.getApi() == ApiType.UntapAll
                    && "Land.YouCtrl".equals(untap.getParam("ValidCards")) && untap.getSubAbility() == null;
        });
    }

    private String name(int i) { return plan.pieces().get(i).name(); }
}
