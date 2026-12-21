package companion.forgepilot;

import forge.ai.ComputerUtilCost;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.cost.CostPartMana;
import forge.game.cost.CostReturn;
import forge.game.player.Player;
import forge.game.spellability.LandAbility;
import forge.game.spellability.SpellAbility;
import forge.game.trigger.TriggerType;
import forge.game.zone.ZoneType;

import java.util.HashSet;
import java.util.Set;

/** Recur an upkeep extra turn, then replay the actual land returned as the recurring cost. */
final class UpkeepRecursionLine implements ComboLine {
    private final ComboPlan plan;
    private int turn = -1;
    private int started = -1;
    private int triedDeployment = -1;
    private int chain;
    private int previousReturn = -1;
    private int enchantment;
    private boolean sawExtraTurn;
    private final Set<Integer> landIds = new HashSet<>();
    private int landPlayed = -1;

    UpkeepRecursionLine(ComboPlan plan) { this.plan = plan; }
    @Override public ComboPlan plan() { return plan; }

    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        return ability.isSpell() ? ComboPilot.Kind.NATIVE_DEPLOY : ComboPilot.Kind.NATIVE_OFFER;
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        var game = p.getGame();
        var phases = game.getPhaseHandler();
        var stack = game.getStack();
        if (!pilot.isOwnMain() || stack.isFrozen() || stack.hasSimultaneousStackEntries() || !stack.isEmpty()) return null;
        if (turn != phases.getTurn()) {
            if (previousReturn >= 0 && previousReturn == phases.getTurn() - 1 && landPlayed >= 0) chain++;
            else chain = 0;
            turn = phases.getTurn();
            landPlayed = -1;
        }
        if (chain >= 3 || p.getLife() > 5 || p.getLife() <= 0 || p.getCardsIn(ZoneType.Library).size() < 3) return null;
        var board = ManaLoopPilot.battlefield(p);
        var source = board.get(name(0));
        var live = board.get(name(1));
        if (previousReturn == turn && landPlayed < 0) {
            if (pendingTurn(p) && p.getLandsInPlay().size() < 4) return null;
            if (live == null || live.getId() != enchantment) return null;
            for (var card : p.getCardsIn(ZoneType.Hand)) {
                if (!landIds.contains(card.getId()) || !card.isLand()) continue;
                var land = new LandAbility(card, card.getCurrentState());
                land.setActivatingPlayer(p);
                if (!land.canPlay() || !p.canPlayLand(card, false, land)) return null;
                landPlayed = card.getId();
                return land;
            }
            return null;
        }
        if (landPlayed >= 0 && landIds.contains(landPlayed)) {
            var replayed = p.getLandsInPlay().stream().anyMatch(c -> c.getId() == landPlayed);
            landIds.clear();
            if (replayed && sawExtraTurn) pilot.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PROGRESS, name(1));
        }
        if (started == turn || live != null || p.getLandsPlayedThisTurn() >= p.getMaxLandPlays()) return null;
        var target = p.getCardsIn(ZoneType.Graveyard).stream().filter(c -> c.getName().equals(name(1)) && c.getOwner() == p)
                .findFirst().orElse(null);
        if (target == null) {
            if (triedDeployment == turn || source == null) return null;
            var spell = pilot.castableFromHand(name(1));
            if (spell == null || !upkeepShape(spell.getHostCard()) || !spell.getPayCosts().isOnlyManaCost()) return null;
            triedDeployment = turn;
            return spell;
        }
        if (source == null || !upkeepShape(target) || !p.canDraw() || !pendingTurn(p)) return null;
        var original = ManaLoopPilot.find(source, ApiType.ChangeZone);
        if (original == null || !original.usesTargeting() || original.getSubAbility() != null
                || !"True".equals(original.getParam("SorcerySpeed")) || !"Graveyard".equals(original.getParam("Origin"))
                || !"Battlefield".equals(original.getParam("Destination"))
                || !"Artifact.cmcLEX+YouOwn,Enchantment.cmcLEX+YouOwn".equals(original.getParam("ValidTgts"))
                || original.getPayCosts().getCostParts().size() != 2
                || original.getPayCosts().getCostParts().stream().noneMatch(part -> part instanceof CostReturn ret
                && "1".equals(ret.getAmount()) && "Land".equals(ret.getType()))
                || original.getPayCosts().getCostParts().stream().noneMatch(part -> part instanceof CostPartMana mana
                && mana.getMana().countX() == 1 && mana.getMana().getGenericCost() == 0)) return null;
        var ability = original.copy(p);
        ability.setXManaCostPaid(target.getCMC());
        if (!ability.canTarget(target)) return null;
        ability.getTargets().add(target);
        if (!ability.isTargetNumberValid() || !ability.canPlay() || !ability.checkRestrictions(source, p)
                || !ComputerUtilCost.canPayCost(ability, p, false)) return null;
        landIds.clear();
        p.getLandsInPlay().stream().filter(card -> card.getOwner() == p).forEach(card -> landIds.add(card.getId()));
        if (landIds.isEmpty()) return null;
        started = previousReturn = turn;
        enchantment = target.getId();
        sawExtraTurn = true;
        return ability;
    }

    private static boolean pendingTurn(Player p) { return p.getGame().getPhaseHandler().getExtraTurnForPlayer(p) > 0; }

    private static boolean upkeepShape(Card card) {
        return card.getTriggers().stream().anyMatch(t -> {
            var sac = t.getOverridingAbility();
            var turns = sac == null ? null : sac.getSubAbility();
            return !t.isSuppressed() && t.getMode() == TriggerType.Phase && "Upkeep".equals(t.getParam("Phase"))
                    && "You".equals(t.getParam("ValidPlayer")) && "You".equals(t.getParam("LifeTotal"))
                    && "LE5".equals(t.getParam("LifeAmount")) && sac != null && sac.getApi() == ApiType.Sacrifice
                    && turns != null && turns.getApi() == ApiType.AddTurn && "1".equals(turns.getParam("NumTurns"))
                    && "You".equals(turns.getParam("Defined")) && turns.getSubAbility() == null;
        });
    }

    private String name(int i) { return plan.pieces().get(i).name(); }
}
