package companion.forgepilot;

import forge.ai.ComputerUtilCombat;
import forge.game.GameEntity;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.combat.Combat;
import forge.game.combat.CombatUtil;
import forge.game.keyword.Keyword;
import forge.game.player.Player;
import forge.game.staticability.StaticAbility;
import forge.game.staticability.StaticAbilityMode;
import forge.game.zone.ZoneType;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** A bounded public-board forecast, not an opponent simulation or a substitute for Forge legality. */
final class ReturnSwing {
    static final String VERSION = "stock-first-persist-return-swing-v55";
    static final String PROPERTY = "companion.forgepilot.returnSwing";
    private static final String WHILE_UNTAPPED = "Card.Self+untapped";
    private static final int CANDIDATE_LIMIT = 10;
    private static final Comparator<Card> STURDIEST = Comparator.comparingInt(Card::getNetToughness)
            .reversed().thenComparingInt(Card::getId);
    private static final Comparator<Strike> HEAVIEST = Comparator.comparingInt(Strike::damage)
            .reversed().thenComparingInt(s -> s.card().getId());

    private record Strike(Card card, int damage) {}
    private record Toll(Card source, int mana, boolean needsUntapped) {}
    private record Threat(Strike strike, boolean singleBlock, List<Toll> tolls) {}
    private record Swing(Player player, List<Strike> outgoing, List<Threat> incoming, int mana) {}

    private final Combat combat;
    private final Player player;
    private final List<Card> blockers;
    private final List<Swing> swings;

    private ReturnSwing(Combat combat) {
        this.combat = combat;
        player = combat.getAttackingPlayer();
        blockers = player.getCreaturesInPlay().stream().filter(CombatUtil::canBlock).sorted(STURDIEST).toList();
        var taxes = player.getGame().getCardsIn(ZoneType.Battlefield).stream()
                .flatMap(card -> card.getStaticAbilities().stream())
                .filter(a -> a.checkConditions(StaticAbilityMode.CantAttackUnless)).toList();
        var attacks = combat.getAttackersAndDefenders();
        swings = player.getGame().getPlayersInTurnOrder(player).stream().filter(p -> p.isOpponentOf(player))
                .map(p -> swing(p, taxes, attacks)).toList();
    }

    static List<Card> holdbacks(Combat combat) {
        var player = combat.getAttackingPlayer();
        if (combat.getAttackers().isEmpty() || player.cantLose() || player.cantLoseForZeroOrLessLife()
                || !player.canLoseLife()) return List.of();
        return new ReturnSwing(combat).find();
    }

    private List<Card> find() {
        var stockKills = swings.stream().filter(s -> lethalAttack(s, List.of())).toList();
        if (damageBeforeUntap(List.of(), stockKills) < player.getLife()) return List.of();

        var proposed = new LinkedHashMap<>(combat.getAttackersAndDefenders());
        var constraints = combat.getAttackConstraints();
        int violations = constraints.countViolations(proposed);
        if (violations < 0) return List.of();
        var candidates = proposed.keySet().stream().filter(card -> !card.attackVigilance()
                        && (blockers.contains(card) || swings.stream().flatMap(s -> s.incoming().stream())
                        .flatMap(t -> t.tolls().stream()).anyMatch(t -> t.source() == card && t.needsUntapped())))
                .sorted(STURDIEST).limit(CANDIDATE_LIMIT).toList();

        for (int count = 1; count <= 2; count++) {
            List<Card> best = List.of();
            int bestDamage = player.getLife();
            for (int i = 0; i < candidates.size(); i++) {
                for (int j = count == 1 ? i : i + 1; j < candidates.size(); j++) {
                    var first = candidates.get(i);
                    var second = candidates.get(j);
                    var held = count == 1 ? List.of(first) : List.of(first, second);
                    int damage = damageBeforeUntap(held, stockKills);
                    if (damage < bestDamage && stockKills.stream().allMatch(s -> lethalAttack(s, held))) {
                        var firstTarget = proposed.remove(first);
                        var secondTarget = count == 2 ? proposed.remove(second) : null;
                        int remaining = constraints.countViolations(proposed);
                        proposed.put(first, firstTarget);
                        if (count == 2) proposed.put(second, secondTarget);
                        if (remaining >= 0 && remaining <= violations) {
                            best = held;
                            bestDamage = damage;
                        }
                    }
                    if (count == 1) break;
                }
            }
            if (!best.isEmpty()) return best;
        }
        return List.of();
    }

    private Swing swing(Player opponent, List<StaticAbility> taxes, Map<Card, GameEntity> attacks) {
        var outgoing = new ArrayList<Strike>();
        if (!opponent.cantLose() && !opponent.cantLoseForZeroOrLessLife() && opponent.canLoseLife()) {
            attacks.forEach((card, defender) -> {
                if (defender == opponent && CombatUtil.getAttackCost(player.getGame(), card, defender) == null) {
                    int damage = lifeDamage(opponent, card, false);
                    if (damage > 0) outgoing.add(new Strike(card, damage));
                }
            });
        }
        outgoing.sort(HEAVIEST);
        var incoming = new ArrayList<Threat>();
        boolean taxed = false;
        for (var card : opponent.getCreaturesInPlay()) {
            if (card.isPhasedOut() || !CombatUtil.canAttackNextTurn(card, player)) continue;
            int damage = lifeDamage(player, card, true);
            if (damage == 0) continue;
            var tolls = new ArrayList<Toll>();
            for (var tax : taxes) {
                if (tax.hasParam("IsPresent") && !WHILE_UNTAPPED.equals(tax.getParam("IsPresent"))) continue;
                var cost = tax.getAttackCost(card, player, List.of());
                if (cost == null || !cost.isOnlyManaCost() || !cost.getTotalMana().isPureGeneric()) continue;
                int mana = cost.getTotalMana().getGenericCost();
                if (mana <= 0) continue;
                tolls.add(new Toll(tax.getHostCard(), mana, WHILE_UNTAPPED.equals(tax.getParam("IsPresent"))));
            }
            taxed |= !tolls.isEmpty();
            incoming.add(new Threat(new Strike(card, damage),
                    CombatUtil.getMinNumBlockersForAttacker(card, player) <= 1, tolls));
        }
        incoming.sort(Comparator.comparing(Threat::strike, HEAVIEST));
        return new Swing(opponent, outgoing, incoming, taxed ? manaEstimate(opponent) : Integer.MAX_VALUE);
    }

    static int lifeDamage(Player defender, Card card, boolean doubleStrike) {
        if (card.isInfectDamage(defender)) return 0;
        int power = card.getNetCombatDamage();
        if (power <= 0) return 0;
        int damage = Math.max(0, ComputerUtilCombat.predictDamageTo(defender, power, card, true));
        return doubleStrike && card.hasKeyword(Keyword.DOUBLE_STRIKE) ? 2 * damage : damage;
    }

    // Lower bound: even a weak blocker can stop the whole strike. Give the defender the best chumps.
    private static boolean lethalAttack(Swing swing, List<Card> held) {
        int damage = 0;
        var defenders = swing.player().getCreaturesInPlay();
        int blocks = (int) defenders.stream().filter(CombatUtil::canBlock).count();
        for (var strike : swing.outgoing()) {
            if (held.contains(strike.card())) continue;
            if (blocks > 0 && defenders.stream().anyMatch(b -> CombatUtil.canBlock(strike.card(), b))) blocks--;
            else damage += strike.damage();
        }
        return damage >= swing.player().getLife();
    }

    private int damageBeforeUntap(List<Card> held, List<Swing> kills) {
        var ready = new ArrayList<Card>();
        for (var card : blockers) {
            if (untappedAfterAttack(card, held)) ready.add(card);
        }
        int damage = 0;
        for (var swing : swings) {
            if (kills.contains(swing)) continue;
            int cheapest = Integer.MAX_VALUE;
            var taxed = new ArrayList<Integer>();
            var used = new ArrayList<Card>();
            for (var threat : swing.incoming()) {
                var strike = threat.strike();
                var attacker = strike.card();
                int price = 0;
                for (var toll : threat.tolls()) {
                    if (!toll.needsUntapped() || untappedAfterAttack(toll.source(), held)) price += toll.mana();
                }
                if (price > swing.mana()) continue;
                Card block = null;
                if (threat.singleBlock() && !attacker.hasKeyword(Keyword.TRAMPLE)) {
                    for (int i = ready.size() - 1; i >= 0; i--) {
                        var candidate = ready.get(i);
                        if (!used.contains(candidate) && CombatUtil.canBlock(attacker, candidate)) {
                            if (block == null) block = candidate;
                            if (survives(candidate, attacker)) {
                                block = candidate;
                                break;
                            }
                        }
                    }
                }
                if (block != null) {
                    used.add(block);
                    if (!survives(block, attacker)) ready.remove(block);
                } else if (price == 0) {
                    damage += strike.damage();
                } else {
                    cheapest = Math.min(cheapest, price);
                    taxed.add(strike.damage());
                }
            }
            // Bound taxed damage by spending everything at the cheapest applicable rate.
            for (int i = 0; i < Math.min(taxed.size(), swing.mana() / cheapest); i++) damage += taxed.get(i);
        }
        return damage;
    }

    private boolean untappedAfterAttack(Card card, List<Card> held) {
        return !card.isTapped() && (combat.getDefenderByAttacker(card) == null
                || card.attackVigilance() || held.contains(card));
    }

    private static boolean survives(Card blocker, Card attacker) {
        int power = attacker.getNetCombatDamage();
        if (power <= 0 || !blocker.canBeDestroyed()) return true;
        if (attacker.hasKeyword(Keyword.DEATHTOUCH)) return false;
        return blocker.getNetToughness() > (attacker.hasKeyword(Keyword.DOUBLE_STRIKE) ? 2 * power : power);
    }

    // Count public fixed-output mana generously, including a possible land drop. Unknown production buys no tax credit.
    private static int manaEstimate(Player opponent) {
        int budget = 1;
        for (var card : opponent.getCardsIn(ZoneType.Battlefield)) {
            int best = 0;
            for (var ability : card.getManaAbilities()) {
                if (ability.getApi() != ApiType.Mana || ability.getSubAbility() != null) return Integer.MAX_VALUE;
                var amount = ability.getParamOrDefault("Amount", "1");
                if (!amount.matches("[1-9]")) return Integer.MAX_VALUE;
                best = Math.max(best, amount.charAt(0) - '0');
            }
            budget += best;
        }
        return budget;
    }
}
