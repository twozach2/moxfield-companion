package companion.forgepilot;

import forge.card.mana.ManaCost;
import forge.card.mana.ManaCostShard;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CounterType;
import forge.game.cost.CostPartMana;
import forge.game.cost.CostRemoveCounter;
import forge.game.player.Player;
import forge.game.spellability.Spell;
import forge.game.spellability.SpellAbility;
import forge.game.zone.ZoneType;

import java.util.Comparator;
import java.util.Set;

/** A self-counter battery with a one-counter/one-damage activation. */
final class CounterDamagePayoff {
    static final int MAX_COUNTERS = 48;
    private static final CounterType P1P1 = CounterType.getType("P1P1");
    private static final Set<String> PUMP_PARAMS = Set.of("CounterType", "CounterNum", "Defined");

    record Goal(Card card, long timestamp, boolean cast, Player target, int life, int counters,
                ManaBudget.Price unitPrice, ManaBudget.Price totalPrice) {
        boolean stillAvailable(Player player) {
            var shot = shotShape(card);
            return card.getGameTimestamp() == timestamp && target.getLife() == life && targetable(shot, player, target)
                    && (cast ? card.getOwner() == player && card.isInZone(ZoneType.Hand)
                             : card.getController() == player && card.isInZone(ZoneType.Battlefield)
                                && !card.isPhasedOut() && !card.isFaceDown() && CounterDamagePayoff.counters(card) == counters);
        }

        SpellAbility funding(Player player) {
            if (!stillAvailable(player) || !card.canReceiveCounters(P1P1)) return null;
            if (cast) {
                SpellAbility original = xSpell(card);
                if (original == null || !(original.copy(player) instanceof Spell spell)) return null;
                spell.setXManaCostPaid(life);
                Card host = spell.canPlayFromHost();
                if (host == null) return null;
                var previous = host.getCastSA();
                try {
                    return spell.checkRestrictions(host, player) ? spell : null;
                } finally {
                    host.setCastSA(previous);
                }
            }
            SpellAbility pump = pumpShape(card);
            if (pump == null) return null;
            var ability = pump.copy(player);
            return unitPrice.equals(ManaLoopPilot.ordinaryPrice(ability, player, false)) ? ability : null;
        }
    }

    static boolean supports(Card card) {
        return shotShape(card) != null && pumpShape(card) != null;
    }

    static boolean needsFundingInHand(Card card) {
        return supports(card) && xSpell(card) != null;
    }

    static Goal project(Card card, Player player, boolean cast) {
        if (!supports(card) || (cast && xSpell(card) == null)) return null;
        var pump = pumpShape(card);
        var shot = shotShape(card);
        var unit = cast ? ManaLoopPilot.price(pump.getPayCosts(), false)
                : ManaLoopPilot.ordinaryPrice(pump.copy(player), player, false);
        if (unit == null || !unit.exact().isEmpty() || unit.generic() <= 0) return null;
        int count = cast ? 0 : counters(card);
        for (Player target : player.getOpponents().stream()
                .sorted(Comparator.comparingInt(Player::getLife).thenComparingInt(Player::getId)).toList()) {
            int life = target.getLife();
            if (life <= count || life > MAX_COUNTERS || !targetable(shot, player, target)) continue;
            int cost = cast ? life * 2 : (life - count) * unit.generic();
            var goal = new Goal(card, card.getGameTimestamp(), cast, target, life, count, unit,
                    ManaBudget.Price.of(ManaCost.get(cost)));
            if (goal.funding(player) != null) return goal;
        }
        return null;
    }

    static int counters(Card card) {
        return card.getCounters(P1P1);
    }

    static SpellAbility shot(Card card, Player player, Player target) {
        var original = shotShape(card);
        if (original == null || !targetable(original, player, target)) return null;
        var shot = original.copy(player);
        shot.resetTargets();
        shot.getTargets().add(target);
        return shot.isTargetNumberValid() && shot.canPlay() && shot.checkRestrictions(card, player) ? shot : null;
    }

    private static boolean targetable(SpellAbility original, Player player, Player target) {
        if (original == null || target.hasLost() || target.getLife() <= 0 || !target.canLoseLife()
                || target.cantLose() || target.cantLoseForZeroOrLessLife()) return false;
        var shot = original.copy(player);
        return shot.canTarget(target);
    }

    private static SpellAbility shotShape(Card card) {
        var ability = ManaLoopPilot.find(card, ApiType.DealDamage);
        if (!ManaLoopPilot.damageShape(ability)) return null;
        var parts = ability.getPayCosts().getCostParts();
        // Forge includes an implicit zero-mana part on some non-mana costs.
        var nonzero = parts.stream().filter(part -> !(part instanceof CostPartMana mana)
                || !mana.getMana().isZero()).toList();
        return nonzero.size() == 1 && nonzero.get(0) instanceof CostRemoveCounter remove
                && remove.payCostFromSource() && "1".equals(remove.getAmount()) && P1P1.equals(remove.counter)
                ? ability : null;
    }

    private static SpellAbility pumpShape(Card card) {
        var ability = ManaLoopPilot.find(card, ApiType.PutCounter);
        if (!ManaLoopPilot.simple(ability, ApiType.PutCounter, PUMP_PARAMS)
                || ability.usesTargeting() || !"Self".equals(ability.getParamOrDefault("Defined", "Self"))
                || !"P1P1".equals(ability.getParam("CounterType")) || !"1".equals(ability.getParam("CounterNum"))) {
            return null;
        }
        var cost = ability.getPayCosts().getTotalMana();
        return cost.isPureGeneric() && cost.getGenericCost() > 0
                && ManaLoopPilot.price(ability.getPayCosts(), false) != null ? ability : null;
    }

    private static SpellAbility xSpell(Card card) {
        // Require the printed X->+1/+1 counter mapping, not merely the presence of X.
        if (card.getKeywords().stream().noneMatch(k -> k.getOriginal().equals("etbCounter:P1P1:X"))) return null;
        for (SpellAbility spell : card.getSpells()) {
            var cost = spell.getPayCosts().getTotalMana();
            int shards = 0;
            for (var ignored : cost) shards++;
            if (spell.isBasicSpell() && !spell.usesTargeting() && spell.getSubAbility() == null
                    && shards == 2 && cost.getShardCount(ManaCostShard.X) == 2 && cost.getGenericCost() == 0
                    && spell.getPayCosts().isOnlyManaCost()) return spell;
        }
        return null;
    }
}
