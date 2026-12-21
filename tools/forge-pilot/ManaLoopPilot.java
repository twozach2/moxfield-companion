package companion.forgepilot;

import forge.ai.ComputerUtilMana;
import forge.card.mana.ManaCostShard;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.cost.Cost;
import forge.game.cost.CostAdjustment;
import forge.game.cost.CostPartMana;
import forge.game.cost.CostTap;
import forge.game.mana.ManaCostBeingPaid;
import forge.game.phase.PhaseType;
import forge.game.player.Player;
import forge.game.spellability.AbilityActivated;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbilityMode;
import forge.game.zone.ZoneType;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.function.Consumer;

/** Compile one tap/untap cycle against a public position, then offer one normal Forge action at a time. */
final class ManaLoopPilot {
    static final String VERSION = "mana-loop-reducers-v8";
    private static final int MAX_CYCLES = 12;
    private static final int MAX_COUNTER_CYCLES = 192;
    private static final Set<String> MANA_PARAMS = Set.of("Produced", "Amount");
    private static final Set<String> UNTAP_PARAMS = Set.of("Defined");
    private static final Set<String> DRAW_PARAMS = Set.of("Defined", "NumCards");
    private static final Set<String> DAMAGE_PARAMS = Set.of("ValidTgts", "NumDmg");
    private static final Set<String> COMMON_PARAMS = Set.of("AB", "Cost", "SpellDescription", "AILogic", "AIManaPref");

    enum Action {
        TAP(ComboPilot.Kind.LOOP_TAP),
        UNTAP(ComboPilot.Kind.LOOP_UNTAP),
        PAYOFF(ComboPilot.Kind.LOOP_PAYOFF);

        private final ComboPilot.Kind kind;

        Action(ComboPilot.Kind kind) {
            this.kind = kind;
        }
    }

    private record Source(Card host, long timestamp, int abilityId) {
        Source(SpellAbility ability) {
            this(ability.getHostCard(), ability.getHostCard().getGameTimestamp(), ability.getId());
        }

        boolean isPresent(Map<String, Card> battlefield) {
            return battlefield.get(host.getName()) == host && host.getGameTimestamp() == timestamp;
        }

        SpellAbility bind(Player player) {
            for (SpellAbility ability : host.getSpellAbilities()) {
                if (ability.getId() == abilityId) return ability.copy(player);
            }
            return null;
        }
    }

    record Step(Action action, ManaBudget before, boolean tapped) {}
    private record Plan(ManaLoopRecipe recipe, Source producer, Source untapper, Source payoff, Player target,
                        CounterDamagePayoff.Goal counterGoal,
                        ManaBudget production, ManaBudget.Price untapPrice, ManaBudget.Price payoffPrice,
                        Iterator<Step> steps) {}
    private record Spending(ManaLoopRecipe recipe, CounterDamagePayoff.Goal goal,
                            Card source, long timestamp, int minimumCounters, int expectedLife,
                            int awaitingId, boolean charging) {}

    private final List<ManaLoopRecipe> recipes;
    private final Consumer<ComboPilot.Decision> trace;
    private int attemptedTurn = -1;
    private int prepareAttemptTurn = -1;
    private PhaseType plannedPhase;
    private int awaitingUntapId = -1;
    private Plan plan;
    private Spending spending;

    ManaLoopPilot(List<ManaLoopRecipe> recipes, Consumer<ComboPilot.Decision> trace) {
        this.recipes = List.copyOf(recipes);
        this.trace = trace;
    }

    SpellAbility chooseAction(ComboPilot pilot) {
        if (recipes.isEmpty()) return null;
        Player player = pilot.getPlayer();
        var game = player.getGame();
        var stack = game.getStack();
        var phases = game.getPhaseHandler();
        int turn = phases.getTurn();
        if (turn != attemptedTurn || phases.getPhase() != plannedPhase) abandon();
        if (!pilot.isOwnMain() || stack.hasSimultaneousStackEntries() || stack.isFrozen()) {
            abandon();
            return null;
        }
        if (!stack.isEmpty()) {
            var top = stack.peekAbility();
            // Forge copies the paid activation onto the stack with a fresh ID.
            if (stack.size() != 1 || top.getActivatingPlayer() != player
                    || !ManaLoopEvidence.matches(top, spending == null ? awaitingUntapId : spending.awaitingId)) {
                if (!onlyPendingFundingAndInvestigate(stack, player)) abandon();
            }
            return null;
        }
        awaitingUntapId = -1;

        if (plan == null && spending == null && attemptedTurn == turn) return null;
        var battlefield = battlefield(player);
        var hand = ManaLoopAssembly.hand(player);
        if (plan == null && spending == null
                && recipes.stream().noneMatch(recipe -> present(recipe, battlefield, hand))) return null;
        var pool = ManaBudget.pool(player);
        if (pool == null || (spending != null && hasUnsupportedCostModifier(player, spending.recipe))
                || (plan != null && hasUnsupportedCostModifier(player, plan.recipe))) {
            abandon();
            return null;
        }
        if (spending != null) return spend(pilot, battlefield, pool);
        if (plan == null) {
            for (ManaLoopRecipe recipe : recipes) {
                if (hasUnsupportedCostModifier(player, recipe)) continue;
                plan = project(recipe, battlefield, hand, player, pool, false);
                if (plan != null) break;
            }
            if (plan == null) return prepareUntap(pilot, battlefield, hand, pool, turn);
            attemptedTurn = turn;
            plannedPhase = phases.getPhase();
        }

        Plan active = plan;
        Step step = active.steps.next();
        if (!step.before.equals(pool) || step.tapped != active.producer.host.isTapped()
                || !present(active.recipe, battlefield, hand) || !active.producer.isPresent(battlefield)
                || !active.untapper.isPresent(battlefield)
                || (active.payoff != null && !active.payoff.isPresent(battlefield))) {
            plan = null;
            return null;
        }
        SpellAbility ability = switch (step.action) {
            case TAP -> {
                var tap = active.producer.bind(player);
                // Avoid spending even the next tap if the payoff or untap has become unavailable.
                yield active.production.equals(production(tap, player))
                        && checkedUntap(active, player) != null && checkedPayoff(active, player) != null ? tap : null;
            }
            case UNTAP -> checkedUntap(active, player);
            case PAYOFF -> checkedPayoff(active, player);
        };
        if (ability == null || step.action == Action.PAYOFF) plan = null;
        if (ability != null) {
            if (step.action == Action.UNTAP) awaitingUntapId = ability.getId();
            var kind = step.action.kind;
            if (step.action == Action.PAYOFF) {
                if (active.counterGoal == null) {
                    pilot.watchPayoff(active.recipe, ability, active.target);
                } else {
                    var goal = active.counterGoal;
                    int minimum = goal.cast() ? goal.life() : goal.counters() + 1;
                    spending = new Spending(active.recipe, goal, goal.card(), goal.timestamp(), minimum,
                            goal.life(), ability.getId(), true);
                    kind = ComboPilot.Kind.LOOP_FUND_PAYOFF;
                }
            }
            trace.accept(new ComboPilot.Decision(active.recipe.id(), kind, ability.getHostCard().getName()));
        }
        return ability;
    }

    private void abandon() {
        plan = null;
        spending = null;
    }

    private boolean onlyPendingFundingAndInvestigate(forge.game.zone.MagicStack stack, Player player) {
        if (spending == null || !spending.charging || !spending.goal.cast()) return false;
        for (var item : stack) {
            var ability = item.getSpellAbility();
            if (ability.getActivatingPlayer() != player) return false;
            if (ManaLoopEvidence.matches(ability, spending.awaitingId)) continue;
            // A declared discount support can investigate on the payoff cast. Let
            // that passive trigger resolve, then check the actual board and counters.
            if (!ability.isTrigger() || ability.getApi() != ApiType.Investigate || ability.usesTargeting()
                    || ability.getSubAbility() != null
                    || !spending.recipe.supports().contains(ability.getHostCard().getName())) return false;
        }
        return true;
    }

    private SpellAbility spend(ComboPilot pilot, Map<String, Card> battlefield, ManaBudget pool) {
        var current = spending;
        spending = null;
        var goal = current.goal;
        var player = pilot.getPlayer();
        var card = battlefield.get(goal.card().getName());
        if (card == null || card.getId() != current.source.getId()
                || ((!goal.cast() || !current.charging) && card.getGameTimestamp() != current.timestamp)
                || goal.target().getLife() != current.expectedLife || current.expectedLife <= 0
                || CounterDamagePayoff.counters(card) < current.minimumCounters) return null;
        int counters = CounterDamagePayoff.counters(card);
        if (counters < current.expectedLife) {
            if (!current.charging || !pool.covers(goal.unitPrice())) return null;
            var updated = CounterDamagePayoff.project(card, player, false);
            if (updated == null || updated.target() != goal.target() || !pool.covers(updated.totalPrice())) return null;
            var pump = updated.funding(player);
            if (pump == null) return null;
            spending = new Spending(current.recipe, updated, card, card.getGameTimestamp(), counters + 1,
                    current.expectedLife, pump.getId(), true);
            trace.accept(new ComboPilot.Decision(current.recipe.id(), ComboPilot.Kind.LOOP_FUND_PAYOFF, card.getName()));
            return pump;
        }
        var shot = CounterDamagePayoff.shot(card, player, goal.target());
        if (shot == null) return null;
        if (current.expectedLife > 1) {
            spending = new Spending(current.recipe, goal, card, card.getGameTimestamp(), counters - 1,
                    current.expectedLife - 1, shot.getId(), false);
        }
        pilot.watchPayoff(current.recipe, shot, goal.target());
        trace.accept(new ComboPilot.Decision(current.recipe.id(), ComboPilot.Kind.LOOP_PAYOFF, card.getName()));
        return shot;
    }

    boolean usesPiece(String name) {
        return recipes.stream().anyMatch(recipe -> recipe.deploymentOrder().contains(name));
    }

    private static boolean present(ManaLoopRecipe recipe, Map<String, Card> board, Map<String, Card> hand) {
        if (!board.keySet().containsAll(recipe.supports()) || !board.containsKey(recipe.producer())
                || !board.containsKey(recipe.untapper())) return false;
        var payoff = hand.get(recipe.payoff());
        return board.containsKey(recipe.payoff()) || (payoff != null && CounterDamagePayoff.needsFundingInHand(payoff));
    }

    private SpellAbility prepareUntap(ComboPilot pilot, Map<String, Card> battlefield, Map<String, Card> hand,
                                      ManaBudget pool, int turn) {
        // Stock may have spent the producer to deploy another piece. For a tapped
        // noncreature, prove the loop from an empty pool before spending outside mana.
        if (prepareAttemptTurn == turn || !pool.isEmpty()) return null;
        Player player = pilot.getPlayer();
        for (var recipe : recipes) {
            if (hasUnsupportedCostModifier(player, recipe)) continue;
            var producer = battlefield.get(recipe.producer());
            if (producer == null || !producer.isTapped() || producer.isCreature()) continue;
            var possible = project(recipe, battlefield, hand, player, pool, true);
            if (possible == null) continue;
            var untap = checkedUntap(possible, player);
            if (untap == null || !pilot.canPay(untap)) continue;
            prepareAttemptTurn = turn;
            trace.accept(new ComboPilot.Decision(recipe.id(), ComboPilot.Kind.LOOP_PREPARE_UNTAP,
                    untap.getHostCard().getName()));
            return untap;
        }
        return null;
    }

    private static Plan project(ManaLoopRecipe recipe, Map<String, Card> battlefield, Map<String, Card> hand,
                                Player player, ManaBudget pool, boolean preparing) {
        if (!present(recipe, battlefield, hand)) return null;
        Card producer = battlefield.get(recipe.producer());
        if (producer.isTapped() != preparing) return null;
        Card untapper = battlefield.get(recipe.untapper());
        Card payoff = battlefield.get(recipe.payoff());

        // Only an unambiguous action of each supported shape; alternative abilities are left to stock.
        var tap = find(producer, ApiType.Mana);
        var untap = find(untapper, ApiType.Untap);
        if (tap == null || untap == null) return null;
        var gain = production(tap.copy(player), player, !preparing);
        var untapAbility = untap.copy(player);
        var untapPrice = untapPrice(untapAbility, producer, player);
        if (gain == null || untapPrice == null) return null;
        var goal = payoff == null ? null : find(payoff, ApiType.Draw, ApiType.DealDamage);
        var goalAbility = goal == null ? null : goal.copy(player);
        var target = target(goalAbility, player);
        var goalPrice = payoffPrice(goalAbility, target, player);
        CounterDamagePayoff.Goal counterGoal = null;
        if (goalPrice == null) {
            counterGoal = CounterDamagePayoff.project(payoff == null ? hand.get(recipe.payoff()) : payoff,
                    player, payoff == null);
            if (counterGoal == null) return null;
            goalPrice = counterGoal.totalPrice();
        }
        // Counter payoffs can need substantially more mana than the one-action payoffs.
        var steps = projectSteps(pool, gain, untapPrice, goalPrice,
                counterGoal == null ? MAX_CYCLES : MAX_COUNTER_CYCLES);
        if (steps.isEmpty()) return null;
        var payoffSource = counterGoal == null ? new Source(goal) : null;
        return new Plan(recipe, new Source(tap), new Source(untap), payoffSource, target, counterGoal,
                gain, untapPrice, goalPrice, steps.iterator());
    }

    static List<Step> projectSteps(ManaBudget pool, ManaBudget gain, ManaBudget.Price untapPrice,
                                   ManaBudget.Price goalPrice) {
        return projectSteps(pool, gain, untapPrice, goalPrice, MAX_CYCLES);
    }

    private static List<Step> projectSteps(ManaBudget pool, ManaBudget gain, ManaBudget.Price untapPrice,
                                            ManaBudget.Price goalPrice, int maxCycles) {
        if (pool.covers(goalPrice) || pool.plus(gain).covers(goalPrice)) return List.of();
        var steps = new ArrayList<Step>();
        for (int completedCycles = 0; completedCycles <= maxCycles; completedCycles++) {
            steps.add(new Step(Action.TAP, pool, false));
            var tappedPool = pool.plus(gain);
            if (tappedPool.covers(goalPrice)) {
                steps.add(new Step(Action.PAYOFF, tappedPool, true));
                return List.copyOf(steps);
            }
            if (completedCycles == maxCycles) break;
            var untappedPool = tappedPool.afterUntap(untapPrice);
            if (untappedPool == null || !untappedPool.strictlyImproves(pool)) break;
            steps.add(new Step(Action.UNTAP, tappedPool, true));
            pool = untappedPool;
        }
        return List.of();
    }

    private static SpellAbility checkedUntap(Plan plan, Player player) {
        var ability = plan.untapper.bind(player);
        return plan.untapPrice.equals(untapPrice(ability, plan.producer.host, player)) ? ability : null;
    }

    private static SpellAbility checkedPayoff(Plan plan, Player player) {
        if (plan.counterGoal != null) return plan.counterGoal.funding(player);
        var ability = plan.payoff.bind(player);
        return plan.payoffPrice.equals(payoffPrice(ability, plan.target, player)) ? ability : null;
    }

    private static ManaBudget production(SpellAbility ability, Player player) {
        return production(ability, player, true);
    }

    private static ManaBudget production(SpellAbility ability, Player player, boolean checkTap) {
        if (!producerShape(ability) || (checkTap && !legal(ability, player))) return null;
        var preference = "C".equals(ability.getParam("Produced")) ? ManaCostShard.COLORLESS : ManaCostShard.GREEN;
        return ManaBudget.produced(ComputerUtilMana.predictMana(ability, player, preference));
    }

    private static boolean producerShape(SpellAbility ability) {
        if (!simple(ability, ApiType.Mana, MANA_PARAMS) || !ability.isManaAbility() || ability.usesTargeting()
                || ability.getHostCard().isSnow() || !costIsSingleTap(ability.getPayCosts())) return false;
        String produced = ability.getParam("Produced");
        if (!"C".equals(produced) && !"Special EachColorAmong_Valid Permanent.YouCtrl".equals(produced)) return false;
        if (!ability.getParamOrDefault("Amount", "1").matches("[1-9]")) return false;
        var mana = ability.getManaPart();
        return mana.getManaRestrictions().isEmpty() && mana.getExtraManaRestriction().isEmpty()
                && !mana.isPersistentMana() && !mana.isCombatMana();
    }

    static boolean supportsProducer(Card card) {
        return producerShape(find(card, ApiType.Mana));
    }

    static boolean supportsUntapper(Card card, boolean self) {
        var ability = find(card, ApiType.Untap);
        return simple(ability, ApiType.Untap, UNTAP_PARAMS) && !ability.usesTargeting()
                && (self ? "Self".equals(ability.getParamOrDefault("Defined", "Self"))
                        : card.isAura() && "Enchanted".equals(ability.getParam("Defined")))
                && price(ability.getPayCosts(), false) != null;
    }

    static boolean supportsPayoff(Card card) {
        var ability = find(card, ApiType.Draw, ApiType.DealDamage);
        return CounterDamagePayoff.supports(card)
                || ((drawShape(ability) || damageShape(ability)) && price(ability.getPayCosts(), true) != null);
    }

    private static boolean costIsSingleTap(Cost cost) {
        var parts = cost.getCostParts();
        return parts.size() == 1 && parts.get(0) instanceof CostTap;
    }

    private static ManaBudget.Price untapPrice(SpellAbility ability, Card producer, Player player) {
        if (!simple(ability, ApiType.Untap, UNTAP_PARAMS) || ability.usesTargeting()
                || !untapsProducer(ability, producer)) return null;
        return ordinaryPrice(ability, player, false);
    }

    private static boolean untapsProducer(SpellAbility ability, Card producer) {
        Card host = ability.getHostCard();
        return switch (ability.getParamOrDefault("Defined", "Self")) {
            case "Self" -> host == producer;
            case "Enchanted" -> host.getEnchantingCard() == producer;
            default -> false;
        };
    }

    private static Player target(SpellAbility goal, Player player) {
        if (!damageShape(goal)) return null;
        for (Player opponent : player.getOpponents()) {
            if (lethalTarget(goal, opponent)) return opponent;
        }
        return null;
    }

    private static boolean lethalTarget(SpellAbility ability, Player target) {
        return target != null && !target.hasLost() && target.getLife() == 1
                && target.canLoseLife() && !target.cantLose() && !target.cantLoseForZeroOrLessLife()
                && ability.canTarget(target);
    }

    private static ManaBudget.Price payoffPrice(SpellAbility ability, Player target, Player player) {
        if (drawShape(ability)) {
            if (!player.canDraw() || player.getCardsIn(ZoneType.Library).size() <= 1) return null;
        } else if (damageShape(ability) && lethalTarget(ability, target)) {
            ability.getTargets().add(target);
            if (!ability.isTargetNumberValid()) return null;
        } else {
            return null;
        }
        return ordinaryPrice(ability, player, true);
    }

    private static boolean drawShape(SpellAbility ability) {
        return simple(ability, ApiType.Draw, DRAW_PARAMS) && !ability.usesTargeting()
                && "1".equals(ability.getParamOrDefault("NumCards", "1"))
                && "You".equals(ability.getParamOrDefault("Defined", "You"));
    }

    static boolean damageShape(SpellAbility ability) {
        return simple(ability, ApiType.DealDamage, DAMAGE_PARAMS) && ability.usesTargeting()
                && "1".equals(ability.getParam("NumDmg"));
    }

    static ManaBudget.Price ordinaryPrice(SpellAbility ability, Player player, boolean allowTap) {
        if (!legal(ability, player)) return null;
        var cost = ability.getPayCosts();
        var original = price(cost, allowTap);
        if (original == null) return null;
        // The caller checks the active modifiers before projecting and before every action.
        var adjusted = CostAdjustment.adjust(cost, ability, true);
        if (cost.hasTapCost() != adjusted.hasTapCost() || !original.equals(price(adjusted, allowTap))) return null;
        var mana = new ManaCostBeingPaid(adjusted.getTotalMana());
        CostAdjustment.adjust(mana, ability, player, null, true, false);
        var actual = ManaBudget.Price.of(mana.toManaCost());
        return actual != null && actual.exact().equals(original.exact()) && actual.generic() <= original.generic()
                ? actual : null;
    }

    static ManaBudget.Price price(Cost cost, boolean allowTap) {
        int manaParts = 0;
        int tapParts = 0;
        for (var part : cost.getCostParts()) {
            if (part instanceof CostPartMana) manaParts++;
            else if (allowTap && part instanceof CostTap) tapParts++;
            else return null;
        }
        return manaParts == 1 && tapParts <= 1 ? ManaBudget.Price.of(cost.getTotalMana()) : null;
    }

    private static boolean legal(SpellAbility ability, Player player) {
        return ability.canPlay() && ability.checkRestrictions(ability.getHostCard(), player);
    }

    static boolean simple(SpellAbility ability, ApiType api, Set<String> params) {
        return ability instanceof AbilityActivated && ability.getApi() == api && !ability.isSuppressed()
                && ability.getSubAbility() == null
                && ability.getMapParams().keySet().stream().allMatch(k -> COMMON_PARAMS.contains(k) || params.contains(k));
    }

    static SpellAbility find(Card card, ApiType... apis) {
        SpellAbility found = null;
        for (SpellAbility ability : card.getSpellAbilities()) {
            if (ability instanceof AbilityActivated && !ability.isSuppressed()
                    && List.of(apis).contains(ability.getApi())) {
                if (found != null) return null;
                found = ability;
            }
        }
        return found;
    }

    static Map<String, Card> battlefield(Player player) {
        var cards = new TreeMap<String, Card>();
        for (Card card : player.getCardsIn(ZoneType.Battlefield)) {
            if (card.getController() == player && !card.isPhasedOut() && !card.isFaceDown()) {
                cards.merge(card.getName(), card, (a, b) -> a.getId() < b.getId() ? a : b);
            }
        }
        return cards;
    }

    private static boolean hasUnsupportedCostModifier(Player player, ManaLoopRecipe recipe) {
        // Pool-only quotes are deliberately conservative around cost modifiers. The AI's
        // test quote can miss a static tax that it charges on the actual payment path.
        for (Card card : player.getGame().getCardsIn(List.of(ZoneType.Battlefield, ZoneType.Command))) {
            if (card.isPhasedOut()) continue;
            for (var ability : card.getStaticAbilities()) {
                if (ability.checkConditions(StaticAbilityMode.RaiseCost)
                        || ability.checkConditions(StaticAbilityMode.SetCost)) return true;
                if (ability.checkConditions(StaticAbilityMode.ReduceCost)
                        && (card.getController() != player || !recipe.supports().contains(card.getName())
                            || !"Ability".equals(ability.getParam("Type"))
                            || !"Battlefield".equals(ability.getParam("AffectedZone"))
                            || !ability.getParamOrDefault("Amount", "").matches("[1-9]")
                            || !Set.of("Artifact.YouCtrl", "Land.YouCtrl").contains(ability.getParamOrDefault("ValidCard", "")))) {
                    return true;
                }
            }
        }
        return false;
    }
}
