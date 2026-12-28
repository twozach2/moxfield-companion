package companion.forgepilot;

import forge.ai.ComputerUtilCombat;
import forge.ai.ComputerUtilMana;
import forge.card.mana.ManaCostShard;
import forge.game.GameEntity;
import forge.game.card.Card;
import forge.game.card.CardCollection;
import forge.game.card.CardCollectionView;
import forge.game.combat.Combat;
import forge.game.combat.CombatUtil;
import forge.game.cost.CostDiscard;
import forge.game.cost.CostExile;
import forge.game.cost.CostReturn;
import forge.game.cost.CostSacrifice;
import forge.game.cost.CostTap;
import forge.game.spellability.SpellAbility;
import forge.game.zone.ZoneType;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.BiFunction;

/** Owns a single public-state objective. Executors still own timing, costs, and resolution. */
final class ComboCoordinator {
    static final String VERSION = "shared-terminal-pod-v45";

    private enum Stage {
        UNAVAILABLE, SEEK, RECOVER, DEPLOY, READY
    }

    private record Assessment(Stage stage, int visible, String card, ComboSetup.Status status, ComboSetup.Move move) {
        Assessment(Stage stage, int visible, String card, ComboSetup.Status status) {
            this(stage, visible, card, status, ComboSetup.Move.NONE);
        }

        boolean viable() { return stage != Stage.UNAVAILABLE || move == ComboSetup.Move.SEED; }

        boolean betterThan(Assessment other) {
            if (move.rank() != other.move.rank()) return move.rank() > other.move.rank();
            if (stage != other.stage) return stage.ordinal() > other.stage.ordinal();
            // In the same setup stage, prefer finding the actual last piece over drawing blind.
            if (move != other.move) return move == ComboSetup.Move.TUTOR_FINISH;
            return visible > other.visible;
        }
    }

    private final ComboSetup setup;
    private final List<ComboSetup.Coordinated> goals;
    private final PilotProgress progress;
    private ComboSetup.Coordinated active;
    private Assessment assessment;

    ComboCoordinator(ComboSetup setup, List<ComboSetup.Coordinated> goals, PilotProgress progress) {
        this.setup = setup;
        this.goals = List.copyOf(goals);
        this.progress = progress;
    }

    void refresh(ComboPilot pilot, ComboSetup.Position position, boolean priority) {
        if (!enabled()) return;
        // A cast or paid activation may temporarily move a requirement out of
        // its normal zone. Don't switch away while Forge is resolving that work.
        var player = pilot.getPlayer();
        var stack = player.getGame().getStack();
        boolean idle = stack.isEmpty() && !stack.hasSimultaneousStackEntries() && !stack.isFrozen()
                && stack.getResolvingAbility() == null;
        if (active != null && !idle) return;
        boolean compareMoves = priority && idle && goals.size() > 1;
        var window = compareMoves ? pilot.setupWindow() : ComboSetup.Window.NONE;
        var previous = active;
        var previousState = previous == null ? null : assess(pilot, position, previous, window);
        if (previousState != null && previousState.viable() && setup.continuing(pilot, previous)) return;
        var best = previousState != null && previousState.viable() ? previousState : null;
        var selected = previous;
        for (var goal : goals) {
            if (goal == previous) continue;
            var candidate = assess(pilot, position, goal, window);
            // No reason to drop a viable objective just because another idle
            // plan has more pieces. Break ties in favor of the incumbent.
            if (candidate.viable() && (best == null || (candidate.betterThan(best)
                    && (selected != previous || candidate.move != ComboSetup.Move.NONE)))) {
                best = candidate;
                selected = goal;
            }
        }
        active = best == null ? null : selected;
        if (previous != null && previous != active) {
            if (!previousState.viable()) note(previous, previousState.status, previousState.card);
            else note(previous, ComboSetup.Status.PLAN_SUPERSEDED, null);
        }
        if (active != null && (active != previous || !best.equals(assessment))) note(active, best.status, best.card);
        assessment = active == null ? null : best;
    }

    void commit(ComboSetup.Goal goal) {
        // A legal seed tutor is the only guided action that can start a plan
        // with no visible pieces. Its target is still chosen by native search.
        if (active == null && goal instanceof ComboSetup.Coordinated coordinated) {
            active = coordinated;
            note(active, ComboSetup.Status.PLAN_SEEK, null);
        }
    }

    boolean enabled() { return !goals.isEmpty(); }

    boolean isActive(ComboSetup.Coordinated goal) { return active == goal; }

    boolean allows(ComboSetup.Goal goal) {
        return active == null || !(goal instanceof ComboSetup.Coordinated) || active == goal;
    }

    ComboSetup.Coordinated activeGoal() { return active; }

    String activeId() {
        return active == null ? null : active.setupId();
    }

    private void note(ComboSetup.Coordinated goal, ComboSetup.Status status, String card) {
        if (progress != null) progress.onSetup(goal.setupId(), ComboSetup.Stage.PLAN, status, card);
    }

    private Assessment assess(ComboPilot pilot, ComboSetup.Position position, ComboSetup.Coordinated goal,
                              ComboSetup.Window window) {
        var state = assessPosition(pilot, position, goal);
        if (window == ComboSetup.Window.NONE || (!state.viable() && state.status != ComboSetup.Status.PLAN_NO_ANCHOR)) return state;
        var move = setup.nextMove(pilot, position, goal, state.stage == Stage.READY, window);
        if (!state.viable() && move != ComboSetup.Move.SEED) return state;
        if (move == ComboSetup.Move.NONE) return state;
        return new Assessment(state.stage, state.visible, state.card,
                state.viable() ? state.status : ComboSetup.Status.PLAN_SEEK, move);
    }

    private static Assessment assessPosition(ComboPilot pilot, ComboSetup.Position position, ComboSetup.Coordinated goal) {
        if (!goal.canPursue(pilot, position)) {
            return new Assessment(Stage.UNAVAILABLE, 0, null, ComboSetup.Status.PLAN_RESTRICTED);
        }
        int visible = 0;
        String deploy = null;
        String recover = null;
        String find = null;
        for (String name : goal.deploymentOrder()) {
            if (position.board().containsKey(name)) {
                visible++;
                continue;
            }
            var castable = position.deployable(goal, name);
            if (castable != null) {
                visible++;
                if (deploy == null && (!castable.isInZone(ZoneType.Hand) || !goal.readyFromHand(castable))) deploy = name;
            } else {
                var buried = position.graveyard().get(name);
                if (buried != null) {
                    if (goal.readyFromGraveyard(pilot, buried)) {
                        visible++;
                        continue;
                    }
                    if (!goal.canRecover(position, buried)) {
                        return new Assessment(Stage.UNAVAILABLE, 0, name, ComboSetup.Status.PLAN_INACCESSIBLE);
                    }
                    if (recover == null) recover = name;
                } else if (position.isFaceUpInExile(name)) {
                    return new Assessment(Stage.UNAVAILABLE, 0, name, ComboSetup.Status.PLAN_INACCESSIBLE);
                } else if (find == null) {
                    find = name;
                }
            }
        }
        if (recover != null) return new Assessment(Stage.RECOVER, visible, recover, ComboSetup.Status.PLAN_RECOVER);
        if (visible == 0) return new Assessment(Stage.UNAVAILABLE, 0, null, ComboSetup.Status.PLAN_NO_ANCHOR);
        if (find != null) return new Assessment(Stage.SEEK, visible, find, ComboSetup.Status.PLAN_SEEK);
        if (deploy != null) return new Assessment(Stage.DEPLOY, visible, deploy, ComboSetup.Status.PLAN_DEPLOY);
        return new Assessment(Stage.READY, visible, null, ComboSetup.Status.PLAN_READY);
    }

    private boolean reserves(ComboSetup.Position position, Card card) {
        if (active == null || !active.deploymentOrder().contains(card.getName())) return false;
        return card.equals(position.board().get(card.getName())) || card.equals(position.hand().get(card.getName()));
    }

    CardCollectionView retainSelection(ComboPilot pilot, ComboSetup.Position position,
                                       CardCollectionView stock, CardCollectionView legal,
                                       BiFunction<CardCollection, Integer, CardCollectionView> choose,
                                       ComboPilot.Kind kind) {
        if (active == null || stock.isEmpty()) return stock;
        int endangered = 0;
        for (var card : stock) if (reserves(position, card)) endangered++;
        if (endangered == 0) return stock;
        var alternatives = new CardCollection();
        for (var card : legal) {
            if (!stock.contains(card) && !reserves(position, card)) alternatives.add(card);
        }
        int swaps = Math.min(endangered, alternatives.size());
        if (swaps == 0) return stock;
        var replacements = choose.apply(alternatives, swaps);
        if (replacements.size() != swaps) return stock;
        // Forge's discard chooser consumes entries from its scratch candidates.
        for (var replacement : replacements) {
            if (!legal.contains(replacement) || stock.contains(replacement) || reserves(position, replacement)) return stock;
        }
        var chosen = new CardCollection(stock);
        for (int i = stock.size() - 1, next = 0; next < swaps; i--) {
            var card = stock.get(i);
            if (!reserves(position, card)) continue;
            chosen.set(i, replacements.get(next++));
            pilot.reportRecipe(active.setupId(), kind, card.getName());
        }
        return chosen;
    }

    List<SpellAbility> retainActions(ComboPilot pilot, ComboSetup.Position position, List<SpellAbility> stock) {
        if (active == null || stock == null || stock.isEmpty()) return stock;
        var manaSource = pilot.isOwnMain() && pilot.getPlayer().getGame().getStack().isEmpty()
                ? active.reserveMana(position) : null;
        List<SpellAbility> remaining = null;
        for (var ability : stock) {
            var host = ability.getHostCard();
            Card endangered = reserves(position, host) && (spendsHost(ability, host == manaSource)
                    || active.movesReservedHost(ability)) ? host : null;
            if (endangered == null && manaSource != null && !reserves(position, host)
                    && wouldSpendSource(ability, pilot, manaSource)) endangered = manaSource;
            if (endangered == null) continue;
            pilot.reportRecipe(active.setupId(), ComboPilot.Kind.PLAN_RETAIN_ACTION, endangered.getName());
            // Forge retries an empty action list; null is the priority pass.
            if (stock.size() == 1) return null;
            if (remaining == null) remaining = new ArrayList<>(stock);
            remaining.remove(ability);
        }
        return remaining == null ? stock : remaining.isEmpty() ? null : remaining;
    }

    private static boolean spendsHost(SpellAbility ability, boolean manaSource) {
        var costs = ability.getPayCosts();
        if (costs == null) return false;
        for (var part : costs.getCostParts()) {
            if (manaSource && part instanceof CostTap) return true;
            if ((part instanceof CostSacrifice || part instanceof CostDiscard || part instanceof CostExile
                    || part instanceof CostReturn) && part.payCostFromSource()) return true;
        }
        return false;
    }

    private static boolean wouldSpendSource(SpellAbility ability, ComboPilot pilot, Card source) {
        var costs = ability.getPayCosts();
        if (source.isTapped() || costs == null || !costs.isOnlyManaCost()) return false;
        var cost = costs.getTotalMana();
        if (cost.isZero() || cost.getShardCount(ManaCostShard.X) != 0) return false;
        var player = pilot.getPlayer();
        var quote = ability.copy(player);
        var price = ComputerUtilMana.calculateManaCost(quote.getPayCosts(), quote, player, true, 0, false);
        var sources = ComputerUtilMana.getManaSourcesToPayCost(price, quote, player, false);
        return sources != null && sources.contains(source);
    }

    void retainContestedAttackers(ComboPilot pilot, ComboSetup.Position position, Combat combat) {
        if (active == null) return;
        Map<Card, GameEntity> proposed = null;
        var constraints = combat.getAttackConstraints();
        int violations = 0;
        for (var card : combat.getAttackers()) {
            if (!reserves(position, card) || !hasLegalBlocker(combat, card)) continue;
            if (proposed == null) {
                proposed = new LinkedHashMap<>(combat.getAttackersAndDefenders());
                violations = constraints.countViolations(proposed);
                if (violations < 0) return;
            }
            var target = proposed.remove(card);
            int remaining = constraints.countViolations(proposed);
            if (remaining < 0 || remaining > violations) {
                proposed.put(card, target);
                continue;
            }
            combat.removeFromCombat(card);
            violations = remaining;
            pilot.reportRecipe(active.setupId(), ComboPilot.Kind.PLAN_RETAIN_ATTACK, card.getName());
        }
    }

    void retainBlockers(ComboPilot pilot, ComboSetup.Position position, Combat combat) {
        if (active == null) return;
        var player = position.player();
        for (var blocker : combat.getAllBlockers()) {
            if (!reserves(position, blocker) || !ComputerUtilCombat.blockerWouldBeDestroyed(player, blocker, combat)) continue;
            var assignments = combat.getAttackersBlockedBy(blocker);
            combat.undoBlockingAssignment(blocker);
            if (CombatUtil.validateBlocks(combat, player) != null || ComputerUtilCombat.lifeInSeriousDanger(player, combat)) {
                for (var attacker : assignments) combat.addBlocker(attacker, blocker);
                continue;
            }
            pilot.reportRecipe(active.setupId(), ComboPilot.Kind.PLAN_RETAIN_BLOCK, blocker.getName());
        }
    }

    private static boolean hasLegalBlocker(Combat combat, Card attacker) {
        var defender = combat.getDefenderPlayerByAttacker(attacker);
        if (defender == null) return false;
        int needed = Math.max(1, CombatUtil.getMinNumBlockersForAttacker(attacker, defender));
        for (var blocker : defender.getCreaturesInPlay()) {
            if (CombatUtil.canBlock(attacker, blocker, combat) && --needed == 0) return true;
        }
        return false;
    }
}
