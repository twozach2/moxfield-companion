package companion.forgepilot;

import forge.ai.ComputerUtilMana;
import forge.card.mana.ManaCost;
import forge.card.mana.ManaCostShard;
import forge.game.ability.AbilityKey;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CounterType;
import forge.game.cost.Cost;
import forge.game.cost.CostAdjustment;
import forge.game.cost.CostPartMana;
import forge.game.cost.CostTap;
import forge.game.mana.ManaCostBeingPaid;
import forge.game.phase.PhaseType;
import forge.game.player.Player;
import forge.game.spellability.AbilityActivated;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbility;
import forge.game.staticability.StaticAbilityMode;
import forge.game.trigger.Trigger;
import forge.game.trigger.TriggerType;
import forge.game.trigger.WrappedAbility;
import forge.game.zone.MagicStack;
import forge.game.zone.ZoneType;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.function.Consumer;
import java.util.regex.Pattern;

/** Compile one tap/untap cycle against a public position, then offer one normal Forge action at a time. */
final class ManaLoopPilot {
    private static final int MAX_CYCLES = 12;
    private static final Set<String> MANA_PARAMS = Set.of("Produced", "Amount");
    private static final Set<String> UNTAP_PARAMS = Set.of("Defined");
    private static final Set<String> DRAW_PARAMS = Set.of("Defined", "NumCards");
    private static final Set<String> DAMAGE_PARAMS = Set.of("ValidTgts", "NumDmg");
    private static final Set<String> COMMON_PARAMS = Set.of("AB", "Cost", "SpellDescription", "AILogic", "AIManaPref");
    private static final List<ZoneType> MODIFIER_ZONES = List.of(ZoneType.Battlefield, ZoneType.Stack, ZoneType.Command);
    private static final Set<String> FLAT_SPELL_TAX_PARAMS = Set.of("Mode", "Type", "Activator", "ValidCard", "Amount", "Description");
    private static final String BATTLEFIELD_SELECTOR =
            "(?:Card|Permanent|Artifact|Creature|Enchantment|Land|Planeswalker|Battle)(?:\\.(?:YouCtrl|OppCtrl))?";
    private static final Pattern SIMPLE_BATTLEFIELD_SELECTOR =
            Pattern.compile(BATTLEFIELD_SELECTOR + "(?:," + BATTLEFIELD_SELECTOR + ")*");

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
    private record PricedActions(SpellAbility tap, SpellAbility untap, SpellAbility funding, SpellAbility shot) {}
    private record CostQuote(Card blocker, int castSurcharge) {
        private static final CostQuote UNMODIFIED = new CostQuote(null, 0);
    }
    private record Plan(ManaLoopRecipe recipe, Source producer, Source untapper, Source payoff, Player target,
                        CounterDamagePayoff.Goal counterGoal, PricedActions pricedActions, int castSurcharge,
                        ManaBudget production, ManaBudget.Price untapPrice, ManaBudget.Price payoffPrice,
                        Iterator<Step> steps) {
        boolean genericPayments() {
            return untapPrice != null && untapPrice.exact().isEmpty() && payoffPrice.exact().isEmpty();
        }
    }
    private record Spending(ManaLoopRecipe recipe, CounterDamagePayoff.Goal goal,
                            long timestamp, int minimumCounters, int targetIndex, int expectedLife,
                            int awaitingId, boolean charging) {}

    private final List<ManaLoopRecipe> recipes;
    private final Consumer<ComboPilot.Decision> trace;
    private final PilotProgress progress;
    private final boolean stockFirst;
    private int attemptTurn = -1;
    private final Set<String> attempted = new HashSet<>();
    private final Set<Integer> prepared = new HashSet<>();
    private PhaseType plannedPhase;
    private int awaitingUntapId = -1;
    private Plan plan;
    private Spending spending;

    ManaLoopPilot(List<ManaLoopRecipe> recipes, Consumer<ComboPilot.Decision> trace, PilotProgress progress,
                  boolean stockFirst) {
        this.recipes = List.copyOf(recipes);
        this.trace = trace;
        this.progress = progress;
        this.stockFirst = stockFirst;
    }

    boolean continuing(ComboPilot pilot) {
        if (plan == null && spending == null) return false;
        var phases = pilot.getPlayer().getGame().getPhaseHandler();
        return attemptTurn == phases.getTurn() && plannedPhase == phases.getPhase();
    }

    boolean continuing(ComboPilot pilot, String focus) {
        return continuing(pilot) && (plan != null && plan.recipe.id().equals(focus)
                || spending != null && spending.recipe.id().equals(focus));
    }

    ComboSetup.Move executableMove(ComboPilot pilot, ComboSetup.Position position, ManaLoopRecipe recipe) {
        var player = pilot.getPlayer();
        int turn = player.getGame().getPhaseHandler().getTurn();
        if (attemptTurn == turn && attempted.contains(recipe.id())) return ComboSetup.Move.NONE;
        var payoff = loopPayoff(recipe, position);
        if (payoff == null) return ComboSetup.Move.NONE;
        var pool = ManaBudget.pool(player);
        if (pool == null) return ComboSetup.Move.NONE;
        var producer = position.board().get(recipe.producer());
        boolean tapped = producer.isTapped();
        var projected = project(recipe, position.board(), payoff, player, pool, !tapped, false);
        if (projected != null && payoffAvailable(projected, player)) return ComboSetup.Move.EXECUTE;
        if (!tapped || !canPrepare(producer, pool, turn)) return ComboSetup.Move.NONE;
        projected = project(recipe, position.board(), payoff, player, pool, true, false);
        var untap = projected == null || projected.producer == null ? null : safeUntap(projected, player);
        return untap != null && pilot.canPay(untap) ? ComboSetup.Move.ADVANCE : ComboSetup.Move.NONE;
    }

    SpellAbility chooseAction(ComboPilot pilot, ComboSetup.Position position, String focus) {
        if (recipes.isEmpty()) return null;
        Player player = pilot.getPlayer();
        var game = player.getGame();
        var stack = game.getStack();
        var phases = game.getPhaseHandler();
        int turn = phases.getTurn();
        if (turn != attemptTurn) {
            attempted.clear();
            prepared.clear();
            attemptTurn = turn;
            abandon();
        } else if (phases.getPhase() != plannedPhase) abandon();
        if (!pilot.isOwnMain() || stack.hasSimultaneousStackEntries() || stack.isFrozen()) {
            abandon();
            return null;
        }
        if (!stack.isEmpty()) {
            var top = stack.peekAbility();
            // Forge copies the paid activation onto the stack with a fresh ID.
            if (stack.size() != 1 || top.getActivatingPlayer() != player
                    || !ManaLoopEvidence.matches(top, spending == null ? awaitingUntapId : spending.awaitingId)) {
                if (!onlyExpectedTriggers(stack, player)) {
                    var interrupted = spending != null ? spending.recipe : plan == null ? null : plan.recipe;
                    if (interrupted != null) reject(interrupted, ComboSetup.Status.STACK_INTERRUPTED, top.getHostCard().getName());
                    abandon();
                }
            }
            return null;
        }
        awaitingUntapId = -1;

        var battlefield = position.board();
        if (plan == null && spending == null && recipes.stream().noneMatch(recipe ->
                available(focus, recipe) && loopPayoff(recipe, position) != null)) return null;
        var pool = ManaBudget.pool(player);
        if (pool == null) {
            if (spending != null) rejectPayoff(spending.recipe, ComboSetup.Status.UNSUPPORTED_MANA_POOL);
            else if (plan != null) rejectPayoff(plan.recipe, ComboSetup.Status.UNSUPPORTED_MANA_POOL);
            else for (var recipe : recipes) {
                if (available(focus, recipe) && loopPayoff(recipe, position) != null) {
                    rejectPayoff(recipe, ComboSetup.Status.UNSUPPORTED_MANA_POOL);
                }
            }
            abandon();
            return null;
        }
        if (spending != null) return spend(pilot, battlefield, pool);
        if (plan == null) {
            for (var recipe : recipes) {
                if (!available(focus, recipe)) continue;
                var payoff = loopPayoff(recipe, position);
                if (payoff == null) continue;
                boolean tapped = battlefield.get(recipe.producer()).isTapped();
                plan = project(recipe, battlefield, payoff, player, pool, !tapped, !tapped);
                if (plan != null) break;
            }
            if (plan == null) return prepareUntap(pilot, position, pool, turn, focus);
            attempted.add(plan.recipe.id());
            plannedPhase = phases.getPhase();
        } else {
            var quote = quoteCosts(player, plan.pricedActions);
            if (costBlocked(plan.recipe, quote, true)) {
                abandon();
                return null;
            }
            if (quote.castSurcharge != plan.castSurcharge) {
                rejectPayoff(plan.recipe, ComboSetup.Status.PLAN_INVALIDATED);
                abandon();
                return null;
            }
        }

        Plan active = plan;
        Step step = active.steps.next();
        if (!step.before.equals(active.genericPayments() ? pool.forGenericCosts() : pool)
                || loopPayoff(active.recipe, position) == null
                || (active.producer != null && (step.tapped != active.producer.host.isTapped()
                    || !active.producer.isPresent(battlefield) || !active.untapper.isPresent(battlefield)))
                || (active.payoff != null && !active.payoff.isPresent(battlefield))) {
            rejectPayoff(active.recipe, ComboSetup.Status.PLAN_INVALIDATED);
            plan = null;
            return null;
        }
        if (step.action == Action.PAYOFF && active.counterGoal != null && active.counterGoal.funded()) {
            plan = null;
            var goal = active.counterGoal;
            if (!goal.stillAvailable(player)) {
                rejectPayoff(active.recipe, ComboSetup.Status.PLAN_INVALIDATED);
                return null;
            }
            return fire(pilot, active.recipe, goal, goal.card(), 0, goal.targets().get(0).life());
        }
        SpellAbility ability = switch (step.action) {
            case TAP -> {
                var tap = active.producer.bind(player);
                // Avoid spending even the next tap if the payoff or untap has become unavailable.
                yield active.production.equals(production(tap, player))
                        && checkedUntap(active, player) != null && payoffAvailable(active, player) ? tap : null;
            }
            case UNTAP -> safeUntap(active, player);
            case PAYOFF -> checkedPayoff(active, player);
        };
        if (ability == null || step.action == Action.PAYOFF) plan = null;
        if (ability == null) rejectPayoff(active.recipe, ComboSetup.Status.PLAN_INVALIDATED);
        else {
            if (step.action == Action.UNTAP) awaitingUntapId = ability.getId();
            var kind = step.action.kind;
            if (step.action == Action.PAYOFF) {
                if (active.counterGoal == null) {
                    pilot.watchPayoff(active.recipe, ability, active.target);
                } else {
                    var goal = active.counterGoal;
                    if (goal.origin() == ZoneType.Graveyard) {
                        trace.accept(new ComboPilot.Decision(active.recipe.id(), ComboPilot.Kind.LOOP_RECOVERY_CAST,
                                goal.card().getName()));
                        pilot.watchRecoveryCast(active.recipe, ability);
                    }
                    int minimum = goal.cast() ? goal.required() : goal.counters() + 1;
                    spending = new Spending(active.recipe, goal, goal.timestamp(), minimum,
                            0, goal.targets().get(0).life(), ability.getId(), true);
                    kind = ComboPilot.Kind.LOOP_FUND_PAYOFF;
                }
            }
            trace.accept(new ComboPilot.Decision(active.recipe.id(), kind, ability.getHostCard().getName()));
        }
        return ability;
    }

    private void reject(ManaLoopRecipe recipe, ComboSetup.Status status, String card) {
        if (progress != null) progress.onSetup(recipe.id(), ComboSetup.Stage.FUND, status, card);
    }

    private void rejectPayoff(ManaLoopRecipe recipe, ComboSetup.Status status) {
        reject(recipe, status, recipe.payoff());
    }

    private void abandon() {
        plan = null;
        spending = null;
    }

    private boolean onlyExpectedTriggers(MagicStack stack, Player player) {
        boolean funding = spending != null && spending.charging && spending.goal.cast();
        boolean untapping = plan != null && awaitingUntapId >= 0;
        if (!funding && !untapping) return false;
        int awaited = funding ? spending.awaitingId : awaitingUntapId;
        for (var item : stack) {
            var ability = item.getSpellAbility();
            if (ManaLoopEvidence.matches(ability, awaited) && ability.getActivatingPlayer() == player) continue;
            if (funding && ability.isTrigger() && ability.getActivatingPlayer() == player
                    && ability.getApi() == ApiType.Investigate && !ability.usesTargeting()
                    && ability.getSubAbility() == null) continue;
            if (untapping && ability instanceof WrappedAbility wrapped && !wrapped.isCopied()
                    && millsOnUntap(wrapped.getTrigger(), wrapped.getWrappedAbility())
                    && wrapped.getTriggeringObject(AbilityKey.Card) instanceof Card untapped
                    && untapped.getId() == plan.producer.host.getId() && untapped.getController() == player) continue;
            return false;
        }
        return true;
    }

    private static boolean millsOnUntap(Trigger trigger, SpellAbility effect) {
        return trigger.getMode() == TriggerType.Untaps && "Card".equals(trigger.getParam("ValidCard"))
                && effect != null && effect.getApi() == ApiType.Mill && !effect.usesTargeting()
                && effect.getSubAbility() == null && "TriggeredCardController".equals(effect.getParam("Defined"))
                && "1".equals(effect.getParam("NumCards"));
    }

    private static int millsPerUntap(Player player) {
        int mills = 0;
        for (var card : player.getGame().getCardsIn(ZoneType.Battlefield)) {
            if (card.isFaceDown() || card.isPhasedOut()) continue;
            for (var trigger : card.getTriggers()) {
                if (!trigger.isSuppressed() && millsOnUntap(trigger, trigger.getOverridingAbility())) mills++;
            }
        }
        return mills;
    }

    private SpellAbility spend(ComboPilot pilot, Map<String, Card> battlefield, ManaBudget pool) {
        var current = spending;
        spending = null;
        var goal = current.goal;
        var player = pilot.getPlayer();
        var card = battlefield.get(goal.card().getName());
        if (card == null || card.getId() != goal.card().getId()
                || ((!goal.cast() || !current.charging) && card.getGameTimestamp() != current.timestamp)
                || CounterDamagePayoff.counters(card) < current.minimumCounters) {
            rejectPayoff(current.recipe, ComboSetup.Status.PLAN_INVALIDATED);
            return null;
        }
        int counters = CounterDamagePayoff.counters(card);
        if (current.charging && counters < goal.required()) {
            var updated = goal.afterCharge(card);
            if (!pool.covers(updated.totalPrice(0))) {
                rejectPayoff(current.recipe, ComboSetup.Status.PLAN_INVALIDATED);
                return null;
            }
            if (costBlocked(player, current.recipe, new PricedActions(null, null,
                    CounterDamagePayoff.fundingShape(card, false), CounterDamagePayoff.shotShape(card)))) return null;
            var pump = updated.funding(player);
            if (pump == null) {
                rejectPayoff(current.recipe, ComboSetup.Status.PAYOFF_ACTION_UNAVAILABLE);
                return null;
            }
            spending = new Spending(current.recipe, updated, card.getGameTimestamp(), counters + 1,
                    0, current.expectedLife, pump.getId(), true);
            trace.accept(new ComboPilot.Decision(current.recipe.id(), ComboPilot.Kind.LOOP_FUND_PAYOFF, card.getName()));
            return pump;
        }
        int index = current.targetIndex;
        int life = current.expectedLife;
        if (life == 0) {
            if (!goal.targets().get(index).player().hasLost()) {
                rejectPayoff(current.recipe, ComboSetup.Status.PLAN_INVALIDATED);
                return null;
            }
            life = goal.targets().get(++index).life();
        }
        return fire(pilot, current.recipe, goal, card, index, life);
    }

    private SpellAbility fire(ComboPilot pilot, ManaLoopRecipe recipe, CounterDamagePayoff.Goal goal,
                              Card card, int index, int life) {
        var target = goal.targets().get(index).player();
        if (target.getLife() != life) {
            rejectPayoff(recipe, ComboSetup.Status.PLAN_INVALIDATED);
            return null;
        }
        var player = pilot.getPlayer();
        if (costBlocked(player, recipe, new PricedActions(null, null, null, CounterDamagePayoff.shotShape(card)))) return null;
        var shot = CounterDamagePayoff.shot(card, player, target);
        if (shot == null) {
            rejectPayoff(recipe, ComboSetup.Status.PAYOFF_ACTION_UNAVAILABLE);
            return null;
        }
        if (life > 1 || index + 1 < goal.targets().size()) {
            spending = new Spending(recipe, goal, card.getGameTimestamp(), CounterDamagePayoff.counters(card) - 1,
                    index, life - 1, shot.getId(), false);
        }
        pilot.watchPayoff(recipe, shot, target);
        trace.accept(new ComboPilot.Decision(recipe.id(), ComboPilot.Kind.LOOP_PAYOFF, card.getName()));
        return shot;
    }

    boolean usesPiece(String name) {
        for (var recipe : recipes) {
            if (recipe.usesEnginePiece(name) || recipe.payoff().equals(name)) return true;
        }
        return false;
    }

    private boolean available(String focus, ManaLoopRecipe recipe) {
        return (focus == null || focus.equals(recipe.id())) && !attempted.contains(recipe.id());
    }

    private static Card loopPayoff(ManaLoopRecipe recipe, ComboSetup.Position position) {
        return recipe.hasEngine(position.board().keySet()) ? availablePayoff(recipe, position) : null;
    }

    static Card availablePayoff(ManaLoopRecipe recipe, ComboSetup.Position position) {
        String name = recipe.payoff();
        var payoff = position.board().get(name);
        if (payoff != null) return payoff;
        payoff = position.hand().get(name);
        if (payoff != null) return CounterDamagePayoff.needsFunding(payoff) ? payoff : null;
        payoff = position.graveyard().get(name);
        return payoff != null && CounterDamagePayoff.fundableFromGraveyard(payoff, position.player()) ? payoff : null;
    }

    // Price one hypothetical entry without mutating game state. Once it arrives, the
    // normal executor still validates every action, including recalculating the payoff.
    static ManaCost searchFinishCost(ManaLoopRecipe recipe, ComboSetup.Position position, Card missing) {
        var player = position.player();
        var board = position.board();
        var name = missing.getName();
        boolean newProducer = name.equals(recipe.producer());
        boolean newUntapper = name.equals(recipe.untapper());
        var producer = newProducer ? missing : board.get(recipe.producer());
        var untapper = newUntapper ? missing : board.get(recipe.untapper());
        boolean newPayoff = name.equals(recipe.payoff());
        var payoff = newPayoff ? missing : availablePayoff(recipe, position);
        if (producer == null || untapper == null || payoff == null || (newProducer && producer.isCreature())
                || (producer.isCreature() && producer.isTapped()) || !producer.canUntap(null, true)) return null;
        var projected = CounterDamagePayoff.project(payoff, player, !payoff.isInZone(ZoneType.Battlefield));
        if (!(projected instanceof CounterDamagePayoff.Goal goal) || !goal.coversTable(player)
                || !payoff.canReceiveCounters(CounterType.getType("P1P1"))) return null;

        var tap = find(producer, ApiType.Mana);
        var untap = find(untapper, ApiType.Untap);
        boolean self = producer == untapper;
        if (tap == null || untap == null || !supportsUntapper(untapper, self)) return null;
        tap = tap.copy(player);
        untap = untap.copy(player);
        var gain = production(tap, player, !newProducer && !producer.isTapped());
        var price = newUntapper ? price(untap.getPayCosts(), false) : untapPrice(untap, producer, player);
        if (gain == null || price == null || (!self && !newUntapper && untapper.getEnchantingCard() != producer)) return null;
        // These are the reviewed, deterministic support effects the existing executor
        // sees once the support/producer is in play. Don't forecast other static engines.
        if (recipe.supports().contains(name) && !name.equals("Kinnan, Bonder Prodigy") && !name.equals("Forensic Gadgeteer")) return null;
        if (self && "C".equals(tap.getParam("Produced"))) {
            if (name.equals("Kinnan, Bonder Prodigy")) gain = gain.plus(ManaBudget.produced("C"));
            if (price.generic() > 1 && (name.equals("Forensic Gadgeteer") || (newProducer && board.containsKey("Forensic Gadgeteer")))) {
                price = new ManaBudget.Price(price.exact(), price.generic() - 1);
            }
        } else if (recipe.supports().contains(name)) return null;
        if (newUntapper && !self && "Special EachColorAmong_Valid Permanent.YouCtrl".equals(tap.getParam("Produced"))) {
            for (var color : missing.getColor()) gain = gain.includingColor(color.getShortName());
        }
        var funding = goal.funded() ? null : CounterDamagePayoff.fundingShape(payoff, goal.cast());
        var shot = CounterDamagePayoff.shotShape(payoff);
        var quote = quoteCosts(player, new PricedActions(tap, untap, funding, shot));
        if (quote.blocker != null) return null;
        var goalPrice = goal.totalPrice(quote.castSurcharge);
        int goalMana = goalPrice.generic();
        var empty = ManaBudget.pool(player);
        if (empty == null || !empty.isEmpty()) return null;
        int cycles = cycleLimit(player, producer, funding, goalMana);
        if (goalMana > 0 && (cycles < 0 || projectSteps(empty, gain, price, goalPrice, cycles).isEmpty())) return null;

        ManaCost cast = ManaCost.ZERO;
        if (!newPayoff) {
            var spell = missing.getSpells().stream().filter(sa -> sa.isBasicSpell() && !sa.costHasManaX()
                    && sa.getPayCosts().isOnlyManaCost()).findFirst().orElse(null);
            if (spell == null) return null;
            if (missing.isAura()) {
                var attach = spell.copy(player);
                if (!newUntapper || attach.getApi() != ApiType.Attach || attach.getSubAbility() != null
                        || !attach.canTarget(producer)) return null;
            } else if (spell.usesTargeting()) return null;
            cast = spell.getPayCosts().getTotalMana();
            if (ManaBudget.Price.of(cast) == null) return null;
        }
        if (!newProducer && producer.isTapped() && goalMana > 0) {
            return ManaCost.combine(cast, untap.getPayCosts().getTotalMana());
        }
        return cast;
    }

    private boolean canPrepare(Card producer, ManaBudget pool, int turn) {
        return !producer.isCreature() && (attemptTurn != turn || !prepared.contains(producer.getId())) && pool.isEmpty();
    }

    private SpellAbility prepareUntap(ComboPilot pilot, ComboSetup.Position position, ManaBudget pool, int turn, String focus) {
        // Stock may have spent the producer to deploy another piece. For a tapped
        // noncreature, prove the loop from an empty pool before spending outside mana.
        Player player = pilot.getPlayer();
        var battlefield = position.board();
        for (var recipe : recipes) {
            if (!available(focus, recipe)) continue;
            var payoff = loopPayoff(recipe, position);
            if (payoff == null) continue;
            var producer = battlefield.get(recipe.producer());
            if (!producer.isTapped()) continue;
            if (!canPrepare(producer, pool, turn)) {
                reject(recipe, ComboSetup.Status.PRODUCER_TAPPED, recipe.producer());
                continue;
            }
            var possible = project(recipe, battlefield, payoff, player, pool, true, true);
            if (possible == null || possible.producer == null) continue;
            var untap = safeUntap(possible, player);
            if (untap == null || !pilot.canPay(untap)) {
                reject(recipe, ComboSetup.Status.PRE_UNTAP_UNPAYABLE, recipe.producer());
                continue;
            }
            prepared.add(producer.getId());
            trace.accept(new ComboPilot.Decision(recipe.id(), ComboPilot.Kind.LOOP_PREPARE_UNTAP,
                    untap.getHostCard().getName()));
            return untap;
        }
        return null;
    }

    private Plan project(ManaLoopRecipe recipe, Map<String, Card> battlefield, Card payoff,
                         Player player, ManaBudget pool, boolean allowEngine, boolean report) {
        if (CounterDamagePayoff.supports(payoff)) {
            var quote = CounterDamagePayoff.project(payoff, player, !payoff.isInZone(ZoneType.Battlefield));
            if (quote instanceof CounterDamagePayoff.Rejection rejection) {
                if (report) rejectPayoff(recipe, rejection.status);
                return null;
            }
            var goal = (CounterDamagePayoff.Goal) quote;
            if (stockFirst) {
                if (!goal.coversTable(player)) {
                    if (report) rejectPayoff(recipe, ComboSetup.Status.NO_LETHAL_TARGET);
                    return null;
                }
                return projectCounter(recipe, battlefield, player, pool, goal, allowEngine, report);
            }
            // Prefer more eliminations. Removing the most expensive target gives
            // the cheapest candidate for each smaller number of opponents.
            while (goal.targets().size() > 1) {
                var possible = projectCounter(recipe, battlefield, player, pool, goal, allowEngine, false);
                if (possible != null) return possible;
                goal = goal.withoutLastTarget();
            }
            return projectCounter(recipe, battlefield, player, pool, goal, allowEngine, report);
        }
        if (stockFirst || !allowEngine) return null;
        var funding = find(payoff, ApiType.Draw, ApiType.DealDamage);
        return projectEngine(recipe, battlefield, player, pool, funding, null, null, report);
    }

    private Plan projectCounter(ManaLoopRecipe recipe, Map<String, Card> battlefield, Player player, ManaBudget pool,
                                CounterDamagePayoff.Goal goal, boolean allowEngine, boolean report) {
        if (!goal.actionable(player)) {
            if (report) rejectPayoff(recipe, ComboSetup.Status.PAYOFF_ACTION_UNAVAILABLE);
            return null;
        }
        var funding = goal.funded() ? null : CounterDamagePayoff.fundingShape(goal.card(), goal.cast());
        var shot = CounterDamagePayoff.shotShape(goal.card());
        var basePrice = goal.totalPrice(0);
        if (pool.covers(basePrice)) {
            var actions = new PricedActions(null, null, funding, shot);
            var quote = quoteCosts(player, actions);
            if (costBlocked(recipe, quote, report)) return null;
            var price = quote.castSurcharge == 0 ? basePrice : goal.totalPrice(quote.castSurcharge);
            if (pool.covers(price)) {
                return new Plan(recipe, null, null, null, null, goal, actions, quote.castSurcharge, null, null, price,
                        List.of(new Step(Action.PAYOFF, pool, false)).iterator());
            }
        }
        return allowEngine ? projectEngine(recipe, battlefield, player, pool, funding, shot, goal, report) : null;
    }

    private Plan projectEngine(ManaLoopRecipe recipe, Map<String, Card> battlefield, Player player, ManaBudget pool,
                               SpellAbility funding, SpellAbility shot, CounterDamagePayoff.Goal counterGoal,
                               boolean report) {
        var producer = battlefield.get(recipe.producer());
        var tap = find(producer, ApiType.Mana);
        var untap = find(battlefield.get(recipe.untapper()), ApiType.Untap);
        if (tap == null || untap == null) {
            if (report) reject(recipe, ComboSetup.Status.ENGINE_ACTION_UNAVAILABLE, tap == null ? recipe.producer() : recipe.untapper());
            return null;
        }
        var actions = new PricedActions(tap, untap, funding, shot);
        var quote = quoteCosts(player, actions);
        if (costBlocked(recipe, quote, report)) return null;
        var gain = production(tap.copy(player), player, !producer.isTapped());
        if (gain == null) {
            if (report) reject(recipe, ComboSetup.Status.ENGINE_ACTION_UNAVAILABLE, recipe.producer());
            return null;
        }
        var untapPrice = untapPrice(untap.copy(player), producer, player);
        if (untapPrice == null) {
            if (report) reject(recipe, ComboSetup.Status.ENGINE_ACTION_UNAVAILABLE, recipe.untapper());
            return null;
        }
        boolean counter = counterGoal != null;
        Player target = null;
        ManaBudget.Price goalPrice;
        if (counter) {
            goalPrice = counterGoal.totalPrice(quote.castSurcharge);
        } else {
            var ability = funding == null ? null : funding.copy(player);
            target = target(ability, player);
            goalPrice = payoffPrice(ability, target, player);
            if (goalPrice == null) {
                if (report) rejectPayoff(recipe, ComboSetup.Status.PAYOFF_ACTION_UNAVAILABLE);
                return null;
            }
            if (pool.covers(goalPrice) || pool.plus(gain).covers(goalPrice)) {
                if (report) rejectPayoff(recipe, ComboSetup.Status.PAYOFF_ALREADY_PAYABLE);
                return null;
            }
        }
        // The counter goal is entirely generic and each accepted cycle adds
        // at least one usable mana. Its full price bounds the number of cycles.
        int maxCycles = cycleLimit(player, producer, funding, counter ? goalPrice.generic() : MAX_CYCLES);
        if (maxCycles < 0) return null;
        var steps = projectSteps(pool, gain, untapPrice, goalPrice, maxCycles);
        if (steps.isEmpty()) {
            if (report) rejectPayoff(recipe, ComboSetup.Status.INSUFFICIENT_PROJECTED_MANA);
            return null;
        }
        return new Plan(recipe, new Source(tap), new Source(untap), counter ? null : new Source(funding),
                target, counterGoal, actions, quote.castSurcharge, gain, untapPrice, goalPrice, steps.iterator());
    }

    private static int cycleLimit(Player player, Card producer, SpellAbility funding, int ceiling) {
        int mills = millsPerUntap(player);
        if (mills == 0) return ceiling;
        // Leave the next draw intact, including a preparatory untap if needed.
        int remaining = player.getCardsIn(ZoneType.Library).size() - (drawShape(funding) ? 2 : 1);
        if (producer.isTapped()) remaining -= mills;
        return remaining < 0 ? -1 : Math.min(ceiling, remaining / mills);
    }

    static List<Step> projectSteps(ManaBudget pool, ManaBudget gain, ManaBudget.Price untapPrice,
                                   ManaBudget.Price goalPrice) {
        if (pool.covers(goalPrice) || pool.plus(gain).covers(goalPrice)) return List.of();
        return projectSteps(pool, gain, untapPrice, goalPrice, MAX_CYCLES);
    }

    private static List<Step> projectSteps(ManaBudget pool, ManaBudget gain, ManaBudget.Price untapPrice,
                                            ManaBudget.Price goalPrice, int maxCycles) {
        var steps = new ArrayList<Step>();
        if (untapPrice.exact().isEmpty() && goalPrice.exact().isEmpty()) {
            pool = pool.forGenericCosts();
            gain = gain.forGenericCosts();
        }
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

    private static SpellAbility safeUntap(Plan plan, Player player) {
        int mills = millsPerUntap(player);
        return mills > 0 && player.getCardsIn(ZoneType.Library).size() <= mills ? null : checkedUntap(plan, player);
    }

    private static SpellAbility checkedUntap(Plan plan, Player player) {
        var ability = plan.untapper.bind(player);
        return plan.untapPrice.equals(untapPrice(ability, plan.producer.host, player)) ? ability : null;
    }

    private static boolean payoffAvailable(Plan plan, Player player) {
        return plan.counterGoal == null ? checkedPayoff(plan, player) != null : plan.counterGoal.actionable(player);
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

    private boolean costBlocked(Player player, ManaLoopRecipe recipe, PricedActions actions) {
        return costBlocked(recipe, quoteCosts(player, actions), true);
    }

    private boolean costBlocked(ManaLoopRecipe recipe, CostQuote quote, boolean report) {
        if (quote.blocker == null) return false;
        if (report) reject(recipe, ComboSetup.Status.UNSUPPORTED_COST_MODIFIER, quote.blocker.getName());
        return true;
    }

    private static CostQuote quoteCosts(Player player, PricedActions actions) {
        // Mirror only deterministic generic spell surcharges. Forge still owns
        // the actual cost and payment, and other applicable modifiers fail closed.
        int surcharge = 0;
        for (var card : player.getGame().getCardsIn(MODIFIER_ZONES)) {
            int extra = cardSurcharge(card, player, actions);
            if (extra < 0) return new CostQuote(card, 0);
            surcharge += extra;
        }
        if (actions.funding != null && actions.funding.isSpell()) {
            var host = actions.funding.getHostCard();
            int extra = cardSurcharge(host, player, actions);
            if (extra < 0) return new CostQuote(host, 0);
            surcharge += extra;
        }
        return surcharge == 0 ? CostQuote.UNMODIFIED : new CostQuote(null, surcharge);
    }

    private static int cardSurcharge(Card card, Player player, PricedActions actions) {
        if (card.isPhasedOut()) return 0;
        int surcharge = 0;
        for (var modifier : card.getStaticAbilities()) {
            boolean raise = modifier.checkConditions(StaticAbilityMode.RaiseCost);
            boolean increase = raise || modifier.checkConditions(StaticAbilityMode.SetCost);
            if (!increase && (!modifier.checkConditions(StaticAbilityMode.ReduceCost) || supportedReduction(modifier, card, player))) continue;
            if (couldModify(modifier, actions.tap, player, !increase) || couldModify(modifier, actions.untap, player, !increase)
                    || couldModify(modifier, actions.shot, player, !increase)) return -1;
            if (!couldModify(modifier, actions.funding, player, !increase)) continue;
            if (!raise || !actions.funding.isSpell()) return -1;
            int extra = flatSpellSurcharge(modifier, actions.funding.getHostCard());
            if (extra < 0) return -1;
            surcharge += extra;
        }
        return surcharge;
    }

    private static int flatSpellSurcharge(StaticAbility modifier, Card spell) {
        if (!"Spell".equals(modifier.getParam("Type"))
                || !FLAT_SPELL_TAX_PARAMS.containsAll(modifier.getMapParams().keySet())) return -1;
        // Only type selectors that can be read on a normal, face-up creature cast.
        // Do not infer zone, target, or timing predicates at payment.
        var selector = modifier.getParamOrDefault("ValidCard", "Card");
        if (!"Card".equals(selector) && !"Card.nonCreature".equals(selector) && !"Creature".equals(selector)) return -1;
        if (!modifier.matchesValidParam("ValidCard", spell)) return 0;
        var amount = modifier.getParamOrDefault("Amount", "1");
        if (amount.length() != 1 || amount.charAt(0) < '1' || amount.charAt(0) > '9') return -1;
        return amount.charAt(0) - '0';
    }

    private static boolean supportedReduction(StaticAbility modifier, Card card, Player player) {
        var valid = modifier.getParamOrDefault("ValidCard", "");
        return card.getController() == player
                && "Ability".equals(modifier.getParam("Type")) && "Battlefield".equals(modifier.getParam("AffectedZone"))
                && modifier.getParamOrDefault("Amount", "").matches("[1-9]")
                && ("Artifact.YouCtrl".equals(valid) || "Land.YouCtrl".equals(valid));
    }

    private static boolean couldModify(StaticAbility modifier, SpellAbility action, Player player, boolean reduction) {
        if (action == null) return false;
        var type = modifier.getParamOrDefault("Type", "");
        if (("Spell".equals(type) && !action.isSpell()) || ("Ability".equals(type) && !action.isActivatedAbility())
                || !modifier.matchesValidParam("Activator", player)) return false;
        // Removing counters or tapping for mana has no mana to reduce. A tax
        // on the same action still blocks it, including a future Ballista shot.
        if (reduction && !action.isSpell() && action.getPayCosts().getTotalMana().isZero()) return false;
        var host = action.getHostCard();
        var selector = modifier.getParam("ValidCard");
        // A self-only modifier (such as affinity) can't affect a different spell, even after it moves to the stack.
        if ("Card.Self".equals(selector)) return modifier.getHostCard().getId() == host.getId();
        // Type/controller selectors on permanents survive payment. Don't guess
        // at complex predicates or the future characteristics of a cast card.
        return action.isSpell() || !host.isInZone(ZoneType.Battlefield) || selector == null
                || !SIMPLE_BATTLEFIELD_SELECTOR.matcher(selector).matches() || modifier.matchesValidParam("ValidCard", host);
    }
}
