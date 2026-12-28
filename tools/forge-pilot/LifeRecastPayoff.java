package companion.forgepilot;

import forge.ai.ComputerUtilCombat;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.cost.Cost;
import forge.game.cost.CostAdjustment;
import forge.game.cost.CostPartMana;
import forge.game.cost.CostPayLife;
import forge.game.mana.ManaCostBeingPaid;
import forge.game.player.Player;
import forge.game.replacement.ReplacementType;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbilityCantBeCast;
import forge.game.staticability.StaticAbilityMode;
import forge.game.trigger.TriggerType;
import forge.game.zone.ZoneType;

import java.util.List;

/** Project and pay for a native damage activation funded by a spell-count life trigger. */
final class LifeRecastPayoff {
    static final int CAST_LIFE = 1;
    static final int SHOT_LIFE = 50;
    static final int MAX_DRAWS = 16;
    private static final int LIFE_RESERVE = 5;

    static boolean supports(Card card) {
        return shotShape(card) != null && card.getTriggers().stream().anyMatch(t -> gainTrigger(t.getOverridingAbility())
                && !t.isSuppressed() && t.getMode() == TriggerType.SpellCast
                && "Card".equals(t.getParam("ValidCard")) && "You".equals(t.getParam("ValidActivatingPlayer")));
    }

    static boolean gainTrigger(SpellAbility sa) {
        return sa != null && sa.getApi() == ApiType.GainLife && "You".equals(sa.getParam("Defined"))
                && "Count$ThisTurnCast_Card.YouCtrl".equals(sa.getHostCard().getSVar(sa.getParamOrDefault("LifeAmount", "")))
                && !sa.usesTargeting() && sa.getSubAbility() == null;
    }

    static boolean hasLifeToStart(Player player, int additionalLife) {
        return player.getLife() >= LIFE_RESERVE + CAST_LIFE + additionalLife;
    }

    static int projectedShots(Card battery, Player player, int possibleDraws, int castLife) {
        return projectedShots(battery, player, possibleDraws, castLife, castCount(player));
    }

    static int projectedShots(Card battery, Player player, int possibleDraws, int castLife, int castsSoFar) {
        if (possibleDraws <= 0 || !supports(battery) || !player.canGainLife()
                || (castLife != 0 && !hasLifeToStart(player, 0))
                || player.getGame().getCardsIn(List.of(ZoneType.Battlefield, ZoneType.Command)).stream()
                .filter(c -> !c.isPhasedOut()).anyMatch(c -> c.getStaticAbilities().stream()
                        .anyMatch(sa -> sa.checkConditions(StaticAbilityMode.DisableTriggers))
                        || c.getReplacementEffects().stream().anyMatch(r -> !r.isSuppressed()
                                && (r.getMode() == ReplacementType.GainLife
                                    || (castLife != 0 && r.getMode() == ReplacementType.PayLife))))) return 0;
        int netFirstGain = castsSoFar + 1 - castLife;
        // A forecast is only a guard against spending without a reachable payoff.
        // Every cast and life change is checked again in the live game.
        long projected = player.getLife() + (long) possibleDraws * netFirstGain
                + (long) possibleDraws * (possibleDraws - 1) / 2;
        return (int) Math.min(shotTargets(battery, player).size(), (projected - LIFE_RESERVE) / SHOT_LIFE);
    }

    static int fundedShots(Card battery, Player player) {
        return Math.min(shotTargets(battery, player).size(), Math.max(0, player.getLife() - LIFE_RESERVE) / SHOT_LIFE);
    }

    static int castCount(Player player) {
        return (int) player.getGame().getStack().getSpellsCastThisTurn().stream()
                .filter(sa -> sa.getActivatingPlayer() == player && !sa.isCopied()).count();
    }

    static boolean canPay(SpellAbility ability, Player player, int life) {
        if (player.getLife() < LIFE_RESERVE + life || !player.canPayLife(life, false, ability)
                || !onlyLife(ability.getPayCosts(), life, life == CAST_LIFE)) return false;
        var adjusted = CostAdjustment.adjust(ability.getPayCosts(), ability, true);
        if (!onlyLife(adjusted, life, life == CAST_LIFE)) return false;
        var mana = new ManaCostBeingPaid(adjusted.getTotalMana());
        CostAdjustment.adjust(mana, ability, player, null, true, false);
        return mana.isPaid();
    }

    private static boolean onlyLife(Cost cost, int life, boolean manaValueCost) {
        var parts = cost.getCostParts().stream().filter(p -> !(p instanceof CostPartMana mana)
                || !mana.getMana().isZero()).toList();
        return parts.size() == 1 && parts.get(0) instanceof CostPayLife payment
                && (String.valueOf(life).equals(payment.getAmount())
                    || (manaValueCost && "ConvertedManaCost".equals(payment.getAmount())));
    }

    private static SpellAbility shotShape(Card card) {
        var sa = ManaLoopPilot.find(card, ApiType.DealDamage);
        return ManaLoopPilot.simple(sa, ApiType.DealDamage, java.util.Set.of("NumDmg", "ValidTgts"))
                && sa.usesTargeting() && "Any".equals(sa.getParam("ValidTgts"))
                && "50".equals(sa.getParam("NumDmg")) && onlyLife(sa.getPayCosts(), SHOT_LIFE, false) ? sa : null;
    }

    private static List<Player> shotTargets(Card battery, Player player) {
        var original = shotShape(battery);
        if (original == null) return List.of();
        var shot = original.copy(player);
        return player.getOpponents().stream()
                .filter(p -> !p.hasLost() && p.getLife() > 0 && p.getLife() <= SHOT_LIFE && p.canLoseLife()
                        && !p.cantLose() && !p.cantLoseForZeroOrLessLife() && shot.canTarget(p))
                .sorted(java.util.Comparator.comparingInt(Player::getId)).toList();
    }

    /** Zero means at least one surviving opponent cannot be finished with a single legal Reservoir shot. */
    static int tableShots(Card battery, Player player) {
        var original = shotShape(battery);
        if (original == null || StaticAbilityCantBeCast.cantBeActivatedAbility(original.copy(player), battery, player)) return 0;
        var targets = shotTargets(battery, player);
        int survivors = 0;
        for (var opponent : player.getOpponents()) if (!opponent.hasLost()) survivors++;
        return targets.size() == survivors && targets.stream().allMatch(target ->
                ComputerUtilCombat.predictDamageTo(target, SHOT_LIFE, battery, false) >= target.getLife()) ? survivors : 0;
    }

    record Shot(SpellAbility ability, Player target) {}

    static Shot lethalShot(Card battery, Player player) {
        var targets = shotTargets(battery, player);
        if (targets.isEmpty()) return null;
        var target = targets.get(0);
        var shot = shotShape(battery).copy(player);
        shot.resetTargets();
        shot.getTargets().add(target);
        return shot.isTargetNumberValid() && shot.canPlay() && shot.checkRestrictions(battery, player)
                && canPay(shot, player, SHOT_LIFE) ? new Shot(shot, target) : null;
    }

    private LifeRecastPayoff() {}
}
