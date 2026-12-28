package companion.forgepilot;

import forge.ai.ComputerUtilCombat;
import forge.ai.ComputerUtilMana;
import forge.game.ability.AbilityKey;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.combat.CombatUtil;
import forge.game.keyword.Keyword;
import forge.game.player.Player;
import forge.game.replacement.ReplacementType;
import forge.game.spellability.Spell;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbilityMode;
import forge.game.zone.ZoneType;

import java.util.ArrayList;
import java.util.List;

/** A public-board comparison, only when one spell has to do the job this turn. */
final class BlockerBeforeRemoval {
    static final String PROPERTY = "companion.forgepilot.blockerBeforeRemoval";
    static final String VERSION = "stock-first-persist-blocker-first-v56";
    private static final List<ZoneType> EFFECT_ZONES = List.of(ZoneType.Battlefield, ZoneType.Command);

    private record Strike(Card attacker, int damage, boolean singleBlock) {}
    private record Defense(int damage, int exposedBlocks) {}

    static Spell choose(Player player, SpellAbility removal) {
        var target = removal.getTargetCard();
        if (!removal.isSpell() || !removal.getHostCard().isInstant() || removal.getTargets().size() != 1
                || target == null || !target.isCreature() || !target.isInZone(ZoneType.Battlefield)
                || !target.getController().isOpponentOf(player) || !removesCreature(removal, target)
                || player.getSpellsCastThisTurn() != 0 || !player.canLoseLife() || player.cantLose()
                || player.cantLoseForZeroOrLessLife()
                || player.getCreaturesInPlay().stream().anyMatch(CombatUtil::canBlock)) return null;

        var game = player.getGame();
        var effects = game.getCardsIn(EFFECT_ZONES);
        boolean capped = false;
        for (var source : effects) {
            if (source.isPhasedOut()) continue;
            for (var restriction : source.getStaticAbilities()) {
                if (restriction.checkConditions(StaticAbilityMode.CantBeCast)
                        && "1".equals(restriction.getParam("NumLimitEachTurn"))
                        && "Card".equals(restriction.getParamOrDefault("ValidCard", "Card"))
                        && "Player".equals(restriction.getParam("Caster"))) {
                    // Removing the cap can leave time to deploy a blocker too.
                    if (source == target) return null;
                    capped = true;
                }
            }
        }
        if (!capped) return null;

        var swings = new ArrayList<List<Strike>>();
        int damageAfterRemoval = 0;
        for (var rival : game.getPlayersInTurnOrder(player)) {
            if (!rival.isOpponentOf(player)) continue;
            var strikes = new ArrayList<Strike>();
            for (var attacker : rival.getCreaturesInPlay()) {
                if (attacker.isPhasedOut() || !CombatUtil.canAttackNextTurn(attacker, player)) continue;
                int damage = ReturnSwing.lifeDamage(player, attacker, true);
                if (damage == 0) continue;
                // Don't assume a taxed attacker could join the swing for free.
                if (CombatUtil.getAttackCost(game, attacker, player) != null) return null;
                strikes.add(new Strike(attacker, damage, !attacker.hasKeyword(Keyword.TRAMPLE)
                        && CombatUtil.canAttackerBeBlockedWithAmount(attacker, 1, player)));
                if (attacker != target) damageAfterRemoval += damage;
            }
            if (!strikes.isEmpty()) swings.add(strikes);
        }
        if (damageAfterRemoval < player.getLife()) return null;

        var mana = ordinaryMana(player);
        if (mana == null) return null;
        Spell best = null;
        var bestDefense = new Defense(player.getLife(), Integer.MAX_VALUE);
        int bestCost = Integer.MAX_VALUE;
        for (var blocker : player.getCardsIn(ZoneType.Hand)) {
            if (!CombatUtil.canBlock(blocker) || blocker.hasKeyword(Keyword.HASTE)) continue;
            var defense = defend(swings, blocker);
            if (defense.damage() >= player.getLife() || defense.damage() > bestDefense.damage()
                    || defense.damage() == bestDefense.damage() && defense.exposedBlocks() > bestDefense.exposedBlocks()
                    || !normalEntry(blocker, effects)) continue;
            for (var ability : blocker.getSpells()) {
                if (!ability.isBasicSpell() || ability.usesTargeting() || ability.costHasManaX()
                        || !ability.getPayCosts().isOnlyManaCost() || !(ability.copy(player) instanceof Spell spell)
                        || !ComboPilot.castAllowed(spell, player)) continue;
                var cost = ComputerUtilMana.calculateManaCost(spell.getPayCosts(), spell, player, true, 0, false).toManaCost();
                var price = ManaBudget.Price.of(cost);
                if (price == null || !mana.covers(price)) continue;
                int manaValue = cost.getCMC();
                if (best != null && defense.equals(bestDefense) && (manaValue > bestCost
                        || manaValue == bestCost && blocker.getId() > best.getHostCard().getId())) continue;
                bestDefense = defense;
                bestCost = manaValue;
                best = spell;
                break;
            }
        }
        return best;
    }

    private static boolean removesCreature(SpellAbility spell, Card target) {
        return spell.getApi() == ApiType.Destroy ? target.canBeDestroyed()
                : spell.getApi() == ApiType.ChangeZone && "Battlefield".equals(spell.getParam("Origin"))
                        && "Exile".equals(spell.getParam("Destination"));
    }

    private static Defense defend(List<List<Strike>> swings, Card blocker) {
        int total = 0;
        int exposed = 0;
        for (var strikes : swings) {
            int prevented = 0;
            boolean hitsBlocker = false;
            for (var strike : strikes) {
                total += strike.damage();
                var attacker = strike.attacker();
                if (strike.damage() < prevented || !strike.singleBlock() || !CombatUtil.canBlock(attacker, blocker)) continue;
                boolean firstStrikeKill = blocker.hasFirstStrike() && !attacker.hasFirstStrike() && !attacker.hasDoubleStrike()
                        && attacker.canBeDestroyed() && !attacker.hasKeyword(Keyword.INDESTRUCTIBLE)
                        && ComputerUtilCombat.predictDamageTo(attacker, blocker.getNetCombatDamage(), blocker, true)
                        >= attacker.getNetToughness();
                int retaliation = attacker.getNetCombatDamage() * (attacker.hasDoubleStrike() ? 2 : 1);
                // Only count blocks that leave the same blocker available for later opponents.
                if (firstStrikeKill || (!attacker.hasKeyword(Keyword.DEATHTOUCH) && retaliation < blocker.getNetToughness()
                        && (strike.damage() > prevented || hitsBlocker))) {
                    prevented = strike.damage();
                    hitsBlocker = !firstStrikeKill;
                }
            }
            total -= prevented;
            if (hitsBlocker) exposed++;
        }
        return new Defense(total, exposed);
    }

    private static boolean normalEntry(Card blocker, Iterable<Card> effects) {
        var entry = AbilityKey.mapFromAffected(blocker);
        entry.put(AbilityKey.CardLKI, blocker);
        entry.put(AbilityKey.Origin, ZoneType.Stack);
        entry.put(AbilityKey.Destination, ZoneType.Battlefield);
        if (blocker.getReplacementEffects().stream().anyMatch(r -> !r.isSuppressed() && r.getMode() == ReplacementType.Moved
                && r.canReplace(entry))) return false;
        for (var source : effects) {
            if (source.getReplacementEffects().stream().anyMatch(r -> !r.isSuppressed() && r.zonesCheck(source.getZone())
                    && r.getMode() == ReplacementType.Moved && r.canReplace(entry))) return false;
        }
        return true;
    }

    private static ManaBudget ordinaryMana(Player player) {
        var budget = ManaBudget.pool(player);
        if (budget == null) return null;
        // Deterministic lower bound. Forge's speculative AI payment can advance the game RNG.
        for (var land : player.getLandsInPlay()) {
            if (land.isTapped() || land.isPhasedOut() || land.isSnow()) continue;
            for (var ability : land.getManaAbilities()) {
                var part = ability.getManaPart();
                if (ability.getApi() != ApiType.Mana || ability.usesTargeting() || ability.getSubAbility() != null
                        || !ability.getPayCosts().hasTapCost() || ability.getPayCosts().getCostParts().size() != 1
                        || !"1".equals(ability.getParamOrDefault("Amount", "1"))
                        || !part.getManaRestrictions().isEmpty() || !part.getExtraManaRestriction().isEmpty()
                        || part.isPersistentMana() || part.isCombatMana()) continue;
                var produced = part.getOrigProduced();
                if (produced == null || produced.length() != 1) continue;
                var unit = ManaBudget.produced(produced);
                var tap = ability.copy(player);
                if (unit != null && tap.canPlay() && tap.checkRestrictions(land, player)) {
                    budget = budget.plus(unit);
                    break;
                }
            }
        }
        return budget;
    }
}
