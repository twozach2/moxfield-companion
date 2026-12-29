package companion.forgepilot;

import forge.ai.ComputerUtilCombat;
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
import forge.game.staticability.StaticAbilityCantBeCast;
import forge.game.zone.ZoneType;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Set;

/** A self-counter battery with a one-counter/one-damage activation. */
final class CounterDamagePayoff {
    private static final int MAX_TARGET_LIFE = 48;
    private static final CounterType P1P1 = CounterType.getType("P1P1");
    private static final Set<String> PUMP_PARAMS = Set.of("CounterType", "CounterNum", "Defined");

    sealed interface Projection permits Goal, Rejection {}

    record Target(Player player, int life) {}

    enum Rejection implements Projection {
        ACTION_UNAVAILABLE(ComboSetup.Status.PAYOFF_ACTION_UNAVAILABLE),
        NO_TARGET(ComboSetup.Status.NO_LETHAL_TARGET);

        final ComboSetup.Status status;

        Rejection(ComboSetup.Status status) {
            this.status = status;
        }
    }

    record Goal(Card card, long timestamp, ZoneType origin, List<Target> targets, int required, int counters,
                ManaBudget.Price unitPrice) implements Projection {
        boolean coversTable(Player player) {
            int survivors = 0;
            for (Player opponent : player.getOpponents()) if (!opponent.hasLost()) survivors++;
            var shot = shotShape(card);
            return targets.size() == survivors && shot != null
                    && !StaticAbilityCantBeCast.cantBeActivatedAbility(shot.copy(player), card, player)
                    && targets.stream().allMatch(target -> ComputerUtilCombat.predictDamageTo(target.player(), 1, card, false) == 1);
        }

        boolean cast() { return origin != ZoneType.Battlefield; }
        boolean funded() { return counters >= required; }

        Goal withoutLastTarget() {
            int last = targets.size() - 1;
            return new Goal(card, timestamp, origin, targets.subList(0, last),
                    required - targets.get(last).life(), counters, unitPrice);
        }

        ManaBudget.Price totalPrice(int castSurcharge) {
            int mana = cast() ? required * 2 + castSurcharge : Math.max(0, required - counters) * unitPrice.generic();
            return ManaBudget.Price.of(ManaCost.get(mana));
        }

        Goal afterCharge(Card permanent) {
            return new Goal(permanent, permanent.getGameTimestamp(), ZoneType.Battlefield, targets,
                    required, CounterDamagePayoff.counters(permanent), unitPrice);
        }

        boolean stillAvailable(Player player) {
            var shot = shotShape(card);
            return card.getGameTimestamp() == timestamp && targets.stream().allMatch(target ->
                    target.player().getLife() == target.life() && targetable(shot, player, target.player()))
                    && (cast() ? card.getOwner() == player && card.isInZone(origin)
                             : card.getController() == player && card.isInZone(ZoneType.Battlefield)
                                && !card.isPhasedOut() && !card.isFaceDown() && CounterDamagePayoff.counters(card) == counters);
        }

        boolean actionable(Player player) {
            return funded() ? stillAvailable(player) && shot(card, player, targets.get(0).player()) != null
                    : funding(player) != null;
        }

        SpellAbility funding(Player player) {
            if (!stillAvailable(player) || !card.canReceiveCounters(P1P1)) return null;
            if (cast()) {
                SpellAbility original = xSpell(card);
                if (original == null || !(original.copy(player) instanceof Spell spell)) return null;
                spell.setXManaCostPaid(required);
                if (origin == ZoneType.Hand) return ComboPilot.castAllowed(spell, player) ? spell : null;
                for (var option : card.getMayPlay().values()) {
                    if (!ComboPilot.normalGraveyardCastPermission(option, player)) continue;
                    spell.setMayPlay(option);
                    if (ComboPilot.castAllowed(spell, player)) return spell;
                }
                return null;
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

    static boolean needsFunding(Card card) {
        return supports(card) && xSpell(card) != null;
    }

    static boolean fundableFromGraveyard(Card card, Player player) {
        return ComboPilot.hasNormalGraveyardCastPermission(card, player) && needsFunding(card);
    }

    static SpellAbility fundingShape(Card card, boolean cast) {
        return cast ? xSpell(card) : pumpShape(card);
    }

    static Projection project(Card card, Player player, boolean cast) {
        var pump = pumpShape(card);
        var shot = shotShape(card);
        if (pump == null || shot == null || (cast && xSpell(card) == null)) return Rejection.ACTION_UNAVAILABLE;
        var unit = cast ? ManaLoopPilot.price(pump.getPayCosts(), false)
                : ManaLoopPilot.ordinaryPrice(pump.copy(player), player, false);
        if (unit == null || !unit.exact().isEmpty() || unit.generic() <= 0) return Rejection.ACTION_UNAVAILABLE;
        var origin = !cast ? ZoneType.Battlefield : card.isInZone(ZoneType.Graveyard) ? ZoneType.Graveyard : ZoneType.Hand;
        int count = cast ? 0 : counters(card);
        var targets = new ArrayList<Target>();
        int required = 0;
        for (Player opponent : player.getOpponents().stream()
                .sorted(Comparator.comparingInt(Player::getLife).thenComparingInt(Player::getId)).toList()) {
            int life = opponent.getLife();
            if (life > MAX_TARGET_LIFE || !targetable(shot, player, opponent)) continue;
            targets.add(new Target(opponent, life));
            required += life;
        }
        if (targets.isEmpty()) return Rejection.NO_TARGET;
        return new Goal(card, card.getGameTimestamp(), origin, List.copyOf(targets), required, count, unit);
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

    static SpellAbility shotShape(Card card) {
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
