package companion.forgepilot;

import forge.ai.ComputerUtilCost;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.cost.CostAdjustment;
import forge.game.cost.CostPartMana;
import forge.game.cost.CostTapType;
import forge.game.mana.ManaCostBeingPaid;
import forge.game.player.Player;
import forge.game.spellability.SpellAbility;
import forge.game.trigger.TriggerType;
import forge.game.zone.ZoneType;
import forge.game.staticability.StaticAbilityMode;

import java.util.HashSet;
import java.util.Set;

/** Untap the very Dwarf used in the artifact tap payment, counting real Treasures. */
final class TapTreasureLine implements ComboLine {
    private final ComboPlan plan;
    private final Set<String> deployments = new HashSet<>();
    private int turn = -1;
    private int completed;
    private int pending = -1;
    private int before;
    private int automatonId;
    private long automatonTimestamp;
    private boolean stopped;

    TapTreasureLine(ComboPlan plan) { this.plan = plan; }
    @Override public ComboPlan plan() { return plan; }
    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        return ability.isSpell() ? ComboPilot.Kind.NATIVE_DEPLOY : ComboPilot.Kind.NATIVE_OFFER;
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        var game = p.getGame();
        if (turn != game.getPhaseHandler().getTurn()) {
            turn = game.getPhaseHandler().getTurn();
            completed = 0;
            pending = -1;
            stopped = false;
            deployments.clear();
        }
        if (!pilot.isOwnMain()) {
            if (pending >= 0) stopped = true;
            return null;
        }
        var stack = game.getStack();
        if (stack.isFrozen() || stack.hasSimultaneousStackEntries() || !stack.isEmpty() || stopped) return null;
        var board = ManaLoopPilot.battlefield(p);
        var leader = board.get(name(0));
        var clock = board.get(name(1));
        var dwarf = board.get(name(2));
        if (pending >= 0) {
            pending = -1;
            if (dwarf == null || dwarf.getId() != automatonId || dwarf.getGameTimestamp() != automatonTimestamp
                    || dwarf.isTapped() || treasures(p) != before + 1) {
                stopped = true;
                return null;
            }
            completed++;
            pilot.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PROGRESS, name(0));
        }
        if (leader == null || clock == null || dwarf == null) {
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
        if (completed == 5 || treasures(p) >= 5 || dwarf.isTapped() || !dwarf.isArtifact()
                || !dwarf.getType().hasCreatureType("Dwarf") || !tapTrigger(leader)
                || game.getCardsIn(java.util.List.of(ZoneType.Battlefield, ZoneType.Command)).stream()
                .filter(c -> !c.isPhasedOut()).flatMap(c -> c.getStaticAbilities().stream())
                .anyMatch(a -> a.checkConditions(StaticAbilityMode.DisableTriggers))) return null;
        var original = ManaLoopPilot.find(clock, ApiType.Untap);
        if (!ManaLoopPilot.simple(original, ApiType.Untap, Set.of("ValidTgts"))
                || !"Artifact".equals(original.getParam("ValidTgts")) || !tapTwo(original.getPayCosts())) return null;
        var action = original.copy(p);
        if (!action.canTarget(dwarf)) return null;
        action.getTargets().add(dwarf);
        if (!action.isTargetNumberValid() || !action.canPlay() || !action.checkRestrictions(clock, p)
                || !ComputerUtilCost.canPayCost(action, p, false)) return null;
        var adjusted = CostAdjustment.adjust(action.getPayCosts(), action, true);
        if (!tapTwo(adjusted)) return null;
        var mana = new ManaCostBeingPaid(adjusted.getTotalMana());
        CostAdjustment.adjust(mana, action, p, null, true, false);
        if (!mana.isPaid()) return null;
        // This pinned AI cost path chooses via a static helper. Drive it only where the Dwarf
        // must be one of the two legal choices, rather than guessing which artifact stock taps.
        long choices = p.getCardsIn(ZoneType.Battlefield).stream().filter(c -> c.isArtifact() && !c.isTapped()
                && c.getController() == p && !c.isPhasedOut() && !c.isFaceDown()).count();
        if (choices != 2) return null;
        before = treasures(p);
        pending = action.getId();
        automatonId = dwarf.getId();
        automatonTimestamp = dwarf.getGameTimestamp();
        return action;
    }

    private static boolean tapTwo(forge.game.cost.Cost cost) {
        var parts = cost.getCostParts().stream().filter(p -> !(p instanceof CostPartMana m) || !m.getMana().isZero()).toList();
        return parts.size() == 1 && parts.get(0) instanceof CostTapType tap
                && "2".equals(tap.getAmount()) && "Artifact".equals(tap.getType()) && tap.canTapSource;
    }

    private static boolean tapTrigger(Card card) {
        return card.getTriggers().stream().anyMatch(t -> {
            var sa = t.getOverridingAbility();
            return !t.isSuppressed() && t.getMode() == TriggerType.Taps && "Dwarf.YouCtrl".equals(t.getParam("ValidCard"))
                    && sa != null && sa.getApi() == ApiType.Token && "You".equals(sa.getParam("TokenOwner"))
                    && "c_a_treasure_sac".equals(sa.getParam("TokenScript")) && sa.getSubAbility() == null;
        });
    }

    private static int treasures(Player p) {
        return (int) p.getCardsIn(ZoneType.Battlefield).stream().filter(c -> c.getController() == p
                && !c.isPhasedOut() && c.getType().hasSubtype("Treasure")).count();
    }
    private String name(int i) { return plan.pieces().get(i).name(); }
}
