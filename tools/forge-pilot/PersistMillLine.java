package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.ai.ComputerUtilCombat;
import forge.game.ability.AbilityKey;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CardCollection;
import forge.game.card.CardCollectionView;
import forge.game.card.CounterEnumType;
import forge.game.cost.CostAdjustment;
import forge.game.cost.CostDiscard;
import forge.game.cost.CostSacrifice;
import forge.game.cost.CostTap;
import forge.game.event.GameEventPlayerDamaged;
import forge.game.event.GameEventSpellResolved;
import forge.game.keyword.Keyword;
import forge.game.mana.ManaCostBeingPaid;
import forge.game.phase.PhaseType;
import forge.game.player.GameLossReason;
import forge.game.player.Player;
import forge.game.replacement.ReplacementType;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbilityCantBeCast;
import forge.game.staticability.StaticAbilityMode;
import forge.game.trigger.TriggerType;
import forge.game.trigger.WrappedAbility;
import forge.game.zone.ZoneType;

import java.util.List;
import java.util.Map;
import java.util.Set;

/** Repeat a real, free sacrifice and persist return only while it is making measurable progress. */
final class PersistMillLine implements ComboLine, ComboSetup.Coordinated, ScopedSacrifice {
    private static final int MAX_MILL_CYCLES = 48;
    private static final int MAX_DAMAGE_PER_OPPONENT = 48;
    private static final Set<String> MILL_PARAMS = Set.of("AB", "Cost", "NumCards", "ValidTgts", "SpellDescription");

    record Recipe(ComboPlan plan, boolean extendedTutors, boolean damage) {
        String creature() { return plan.pieces().get(0).name(); }
        String support() { return plan.pieces().get(1).name(); }
        String outlet() { return plan.pieces().get(2).name(); }
    }

    private final Recipe recipe;
    private final List<String> deploymentOrder;
    private final List<String> tutorOrder;
    private int turn = -1;
    private int cycles;
    private boolean stopped;
    private boolean watching;
    private boolean observedAvailability;
    private boolean observedAssembly;
    private final Set<Player> emptiedLibraries = new java.util.LinkedHashSet<>();
    private ComboPilot observer;
    private PhaseType phase;
    private Cycle pending;

    private static final class Cycle {
        final int id;
        final Card creature;
        final long timestamp;
        final Player target;
        final int expected;
        boolean paid;
        boolean payoff;
        boolean damageDealt;
        boolean returnedByPersist;

        Cycle(SpellAbility ability, Card creature, Player target, boolean damage) {
            this.id = ability.getId();
            this.creature = creature;
            this.timestamp = creature.getGameTimestamp();
            this.target = target;
            this.expected = damage ? target.getLife() - 1 : Math.max(0, librarySize(target) - creature.getNetPower());
        }
    }

    PersistMillLine(Recipe recipe) {
        this.recipe = recipe;
        deploymentOrder = List.of(recipe.support(), recipe.outlet(), recipe.creature());
        tutorOrder = List.of(recipe.outlet(), recipe.support(), recipe.creature());
    }

    @Override public List<String> deploymentOrder() { return deploymentOrder; }
    @Override public List<String> tutorOrder() { return tutorOrder; }
    @Override public boolean deployBeforeComplete(String name) { return !recipe.creature().equals(name); }

    @Override public ComboPlan plan() { return recipe.plan(); }

    @Override public ComboSetup.TutorProfile tutorProfile() {
        return recipe.extendedTutors() || recipe.damage() ? ComboSetup.TutorProfile.PERSIST : ComboSetup.TutorProfile.STANDARD;
    }

    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        return ability.isSpell() ? ComboPilot.Kind.PERSIST_DEPLOY : ComboPilot.Kind.PERSIST_SACRIFICE;
    }

    @Override public boolean commandSupport(String name) { return recipe.support().equals(name); }

    @Override public boolean supportsNativeGraveyardDeployment() { return true; }

    @Override public boolean continuing() { return pending != null; }

    @Override public boolean canPursue(ComboPilot pilot, ComboSetup.Position position) {
        var creature = position.visible(recipe.creature());
        if (interferingPermanent(pilot.getPlayer(), creature) != null) return false;
        var support = position.visible(recipe.support());
        if (support == null) support = position.commander(this, recipe.support());
        var outlet = position.visible(recipe.outlet());
        return (creature == null || creature.hasKeyword(Keyword.PERSIST))
                && (support == null || counterSupport(support, creature))
                && (outlet == null || outletAbility(outlet) != null);
    }

    @Override public boolean canDeployNow(ComboPilot pilot) {
        int currentTurn = pilot.getPlayer().getGame().getPhaseHandler().getTurn();
        return currentTurn != turn || (pending == null && !stopped && cycles < cycleLimit(pilot.getPlayer()));
    }

    private int cycleLimit(Player player) {
        // Eliminating an opponent must not shrink the remaining budget.
        return recipe.damage() ? MAX_DAMAGE_PER_OPPONENT * (player.getGame().getRegisteredPlayers().size() - 1)
                : MAX_MILL_CYCLES;
    }

    @Override public ComboSetup.Move executableMove(ComboPilot pilot, ComboSetup.Position position) {
        if (!canDeployNow(pilot)) return ComboSetup.Move.NONE;
        var board = position.board();
        var player = pilot.getPlayer();
        var creature = board.get(recipe.creature());
        if (interferingPermanent(player, creature) != null) return ComboSetup.Move.NONE;
        int completed = player.getGame().getPhaseHandler().getTurn() == turn ? cycles : 0;
        return cycleAbility(null, player, creature, board.get(recipe.support()), board.get(recipe.outlet()),
                cycleLimit(player) - completed) == null ? ComboSetup.Move.NONE : ComboSetup.Move.EXECUTE;
    }

    @Override public SpellAbility chooseStockFirst(ComboPilot pilot, ComboSetup.Position position, boolean idle) {
        if (!idle || !recipe.damage()) return null;
        var board = position.board();
        if (pending != null || deploymentOrder.stream().allMatch(board::containsKey)) {
            return chooseAction(pilot, board, true);
        }
        var missing = soleMissing(board);
        if (missing == null) return chooseCommanderFinish(pilot, position);
        var card = position.deployable(this, missing);
        return card != null && projectsFinish(pilot, position, missing, card)
                ? pilot.deploy(this, position) : null;
    }

    private SpellAbility chooseCommanderFinish(ComboPilot pilot, ComboSetup.Position position) {
        // Take two actions only when the persist creature is already in play. Do not fetch
        // a missing card, guide a recovery target, or re-cast a commander on speculation.
        var creature = position.board().get(recipe.creature());
        if (creature == null) return null;
        var commander = position.commander(this, recipe.support());
        var outlet = position.hand().get(recipe.outlet());
        if (commander == null || outlet == null || !finishWith(pilot, position, creature, commander, outlet, true)) return null;
        var first = prepareDeployment(pilot, position, commander);
        if (first == null) return null;
        var second = prepareDeployment(pilot, position, outlet);
        return second == null ? null : pilot.deployFundedPair(this, first, second);
    }

    String damageOutlet() { return recipe.damage() ? recipe.outlet() : null; }

    boolean canTakeNativeOutlet(ComboPilot pilot, ComboSetup.Position position, Card outlet) {
        var board = position.board();
        var creature = board.get(recipe.creature());
        if (creature == null) return false;
        var support = board.get(recipe.support());
        if (support == null) {
            support = position.commander(this, recipe.support());
            if (support == null || !pilot.canFundCommanderAfterSearch(support)) return false;
        }
        // The acquired card can wait in hand. A cast still requires the live, payable
        // finish once stock has developed its Angels or the player next untaps.
        return finishWith(pilot, position, creature, support, outlet, true);
    }

    String stockFirstSearchTarget(ComboPilot pilot, ComboSetup.Position position, Card revealed) {
        if (!recipe.damage() || !position.board().containsKey(recipe.creature())
                || !position.board().containsKey(recipe.support()) || position.board().containsKey(recipe.outlet())
                || position.deployable(this, recipe.outlet()) != null || position.graveyard().containsKey(recipe.outlet())
                || position.isFaceUpInExile(recipe.outlet())
                || !projectsFinish(pilot, position, recipe.outlet(), revealed)) return null;
        // Only a direct damage outlet with both other pieces already deployed is a one-search line.
        return recipe.outlet();
    }

    private String soleMissing(Map<String, Card> board) {
        String missing = null;
        for (String name : deploymentOrder) {
            if (board.containsKey(name)) continue;
            if (missing != null) return null;
            missing = name;
        }
        return missing;
    }

    private boolean projectsFinish(ComboPilot pilot, ComboSetup.Position position, String missing, Card card) {
        var board = position.board();
        boolean creatureInPlay = !recipe.creature().equals(missing);
        return finishWith(pilot, position, creatureInPlay ? board.get(recipe.creature()) : card,
                recipe.support().equals(missing) ? card : board.get(recipe.support()),
                recipe.outlet().equals(missing) ? card : board.get(recipe.outlet()), creatureInPlay);
    }

    private boolean finishWith(ComboPilot pilot, ComboSetup.Position position, Card creature, Card support,
                               Card outlet, boolean creatureInPlay) {
        if (!canDeployNow(pilot) || !canPursue(pilot, position)) return false;
        var player = pilot.getPlayer();
        if (!readyCreature(creature, player) || !counterSupport(support, creature)
                || interferingPermanent(player, creature) != null) return false;
        if (outlet == null) return tableLethal(player, null);
        // A creature entering can untap Station; the support card isn't assumed to do so.
        if (outlet.isTapped() && creatureInPlay) return false;
        var original = outletAbility(outlet);
        if (original == null) return false;
        var action = original.copy(player);
        return !outletBlocked(player, outlet, action) && (!creatureInPlay || creature.canBeSacrificedBy(action, false))
                && freeSacrifice(action, player) && tableLethal(player, action);
    }

    private static boolean outletBlocked(Player player, Card outlet, SpellAbility action) {
        if (outlet.isInZone(ZoneType.Battlefield)) return StaticAbilityCantBeCast.cantBeActivatedAbility(action, outlet, player);
        // Evaluate battlefield-scoped bans against the uncast outlet's known characteristics.
        for (var source : player.getGame().getCardsIn(ZoneType.STATIC_ABILITIES_SOURCE_ZONES)) {
            for (var rule : source.getStaticAbilities()) {
                if (rule.checkConditions(StaticAbilityMode.CantBeActivated)
                        && "Battlefield".equals(rule.getParamOrDefault("AffectedZone", "Battlefield"))
                        && !rule.getIgnoreEffectCards().contains(outlet) && rule.matchesValidParam("ValidCard", outlet)
                        && rule.matchesValidParam("ValidSA", action) && rule.matchesValidParam("Activator", player)) return true;
            }
        }
        return false;
    }

    private boolean tableLethal(Player player, SpellAbility action) {
        int remaining = cycleLimit(player);
        if (player.getGame().getPhaseHandler().getTurn() == turn) remaining -= cycles;
        boolean targetable = false;
        for (var target : player.getOpponents()) {
            if (target.hasLost()) continue;
            if (!damageTarget(target, remaining)) return false;
            if (action == null ? target.hasKeyword(Keyword.HEXPROOF) || target.hasKeyword(Keyword.SHROUD)
                    : !action.canTarget(target)
                        || ComputerUtilCombat.predictDamageTo(target, 1, action.getHostCard(), false) != 1) return false;
            remaining -= target.getLife();
            targetable = true;
        }
        return targetable;
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        return chooseAction(pilot, null, false);
    }

    private SpellAbility chooseAction(ComboPilot pilot, Map<String, Card> board, boolean stockFirst) {
        Player player = pilot.getPlayer();
        var game = player.getGame();
        var phases = game.getPhaseHandler();
        if (turn != phases.getTurn()) {
            turn = phases.getTurn();
            cycles = 0;
            stopped = false;
            pending = null;
        }
        if (!pilot.isOwnMain() || (pending != null && phase != phases.getPhase())) {
            if (pending != null) stopped = true;
            pending = null;
            return null;
        }
        var stack = game.getStack();
        // Finish the real stack, then verify the cycle and re-quote the next
        // activation. A death trigger is not itself a disruption.
        if (stack.isFrozen() || stack.hasSimultaneousStackEntries() || !stack.isEmpty()) return null;
        if (board == null) board = ManaLoopPilot.battlefield(player);
        var creature = board.get(recipe.creature());
        var support = board.get(recipe.support());
        var outlet = board.get(recipe.outlet());
        observeAssembly(pilot, board);
        if (pending != null) {
            var completed = pending;
            pending = null;
            stopped = !finishCycle(pilot, completed, creature, outlet);
        }
        int remaining = cycleLimit(player) - cycles;
        if (stopped || remaining <= 0) return null;
        var blocker = interferingPermanent(player, creature);
        if (blocker != null) {
            return creature == null || support == null || outlet == null ? null
                    : rejectStart(cycles == 0 ? pilot : null, ComboSetup.Status.BLOCKED, blocker);
        }
        if (creature == null || outlet == null || support == null) return stockFirst ? null : pilot.deploy(this, board);
        var ability = cycleAbility(cycles == 0 ? pilot : null, player, creature, support, outlet, remaining);
        if (ability == null || (stockFirst && !tableLethal(player, ability))) return null;
        if (cycles == 0) pilot.reportSetup(plan(), ComboSetup.Stage.EXECUTE, ComboSetup.Status.OFFERED, recipe.outlet());
        if (!watching) {
            game.subscribeToEvents(this);
            watching = true;
            observer = pilot;
        }
        cycles++;
        phase = phases.getPhase();
        pending = new Cycle(ability, creature, ability.getTargets().getTargetPlayers().iterator().next(), recipe.damage());
        return ability;
    }

    private boolean finishCycle(ComboPilot pilot, Cycle cycle, Card creature, Card outlet) {
        if (!cycle.paid) return stop(pilot, ComboPilot.Kind.PERSIST_PAYMENT_UNCONFIRMED, recipe.outlet());
        if (!cycle.payoff) return stop(pilot, ComboPilot.Kind.PERSIST_PAYOFF_UNCONFIRMED, recipe.outlet());
        if (!cycle.returnedByPersist || creature == null || creature.getId() != cycle.creature.getId()
                || creature.getGameTimestamp() == cycle.timestamp) {
            return stop(pilot, ComboPilot.Kind.PERSIST_RETURN_UNCONFIRMED, recipe.creature());
        }
        if (!readyCreature(creature, pilot.getPlayer())) {
            return stop(pilot, ComboPilot.Kind.PERSIST_NOT_REPEATABLE, recipe.creature());
        }
        if (recipe.damage() && (outlet == null || outlet.isTapped())) {
            return stop(pilot, ComboPilot.Kind.PERSIST_NOT_REPEATABLE, recipe.outlet());
        }
        pilot.reportRecipe(plan().id(), ComboPilot.Kind.PERSIST_CYCLE_RESOLVED, recipe.creature());
        int result = recipe.damage() ? cycle.target.getLife() : librarySize(cycle.target);
        return result == cycle.expected || stop(pilot, ComboPilot.Kind.PERSIST_PAYOFF_CHANGED, cycle.target.getName());
    }

    private boolean stop(ComboPilot pilot, ComboPilot.Kind reason, String card) {
        pilot.reportRecipe(plan().id(), reason, card);
        return false;
    }

    private SpellAbility cycleAbility(ComboPilot start, Player player, Card creature, Card support, Card outlet, int remaining) {
        if (creature == null || support == null || outlet == null) return null;
        if (!readyCreature(creature, player)) {
            var reason = creature.getCounters(CounterEnumType.M1M1) != 0
                    ? ComboSetup.Status.PERSIST_COUNTER_PRESENT : ComboSetup.Status.ENGINE_ACTION_UNAVAILABLE;
            return rejectStart(start, reason, creature);
        }
        if (!counterSupport(support, creature)) return rejectStart(start, ComboSetup.Status.ENGINE_ACTION_UNAVAILABLE, support);
        var original = outletAbility(outlet);
        if (original == null) return rejectStart(start, ComboSetup.Status.PAYOFF_ACTION_UNAVAILABLE, outlet);
        var ability = original.copy(player);
        if (!creature.canBeSacrificedBy(ability, false)) return rejectStart(start, ComboSetup.Status.NO_LEGAL_ACTION, creature);
        if (!ability.canPlay() || !ability.checkRestrictions(outlet, player) || !freeSacrifice(ability, player)) {
            return rejectStart(start, ComboSetup.Status.NO_LEGAL_ACTION, outlet);
        }
        for (Player target : player.getOpponents()) {
            if (target.hasLost() || !ability.canTarget(target)
                    || (recipe.damage() ? !damageTarget(target, remaining) : librarySize(target) == 0)) continue;
            ability.resetTargets();
            ability.getTargets().add(target);
            if (ability.isTargetNumberValid()) return ability;
        }
        return rejectStart(start, ComboSetup.Status.NO_TARGET, outlet);
    }

    private SpellAbility rejectStart(ComboPilot pilot, ComboSetup.Status status, Card card) {
        if (pilot != null) pilot.reportSetup(plan(), ComboSetup.Stage.EXECUTE, status, card.getName());
        return null;
    }

    @Override public boolean ownsPayment(SpellAbility ability) {
        return pending != null && ManaLoopEvidence.matches(ability, pending.id);
    }

    @Override public boolean awaitingPayment() {
        return pending != null && !pending.paid;
    }

    @Override public CardCollectionView selectSacrifice(Player player, SpellAbility ability, String type, boolean effect, int count,
                                       CardCollectionView excluded) {
        var card = ManaLoopPilot.battlefield(player).get(recipe.creature());
        if (pending.paid || effect || count != 1 || !"Creature".equals(type) || ability.getActivatingPlayer() != player
                || !readyCreature(card, player) || card.getId() != pending.creature.getId()
                || card.getGameTimestamp() != pending.timestamp || excluded.contains(card)
                || !card.canBeSacrificedBy(ability, false)) return null;
        pending.paid = true;
        return new CardCollection(card);
    }

    @Subscribe public void onSpellResolved(GameEventSpellResolved event) {
        if (pending == null || !pending.paid || event.hasFizzled()) return;
        var resolving = pending.target.getGame().getStack().getResolvingAbility();
        if (resolving == null || resolving.getId() != event.spell().getId()) return;
        if (ownsPayment(resolving)) {
            pending.payoff = recipe.damage() ? pending.damageDealt && pending.target.getLife() == pending.expected
                    : librarySize(pending.target) == pending.expected;
            if (pending.payoff && recipe.damage()) {
                observer.reportRecipe(plan().id(), ComboPilot.Kind.PERSIST_DAMAGE_RESOLVED, pending.target.getName());
            }
            if (pending.payoff && !recipe.damage() && pending.expected == 0 && emptiedLibraries.add(pending.target)) {
                observer.reportRecipe(plan().id(), ComboPilot.Kind.PERSIST_LIBRARY_EMPTIED, pending.target.getName());
            }
        } else if (resolving.isTrigger() && resolving.getTrigger() != null && resolving.getTrigger().isKeyword(Keyword.PERSIST)
                && resolving.getHostCard().getId() == pending.creature.getId()
                && resolving.getActivatingPlayer() == pending.creature.getOwner()) {
            var returned = ManaLoopPilot.battlefield(resolving.getActivatingPlayer()).get(recipe.creature());
            pending.returnedByPersist = returned != null && returned.getId() == pending.creature.getId()
                    && returned.getGameTimestamp() != pending.timestamp;
        }
    }

    @Subscribe public void onPlayerDamaged(GameEventPlayerDamaged event) {
        if (!recipe.damage() || pending == null || !pending.paid || event.combat() || event.amount() != 1
                || event.target().getId() != pending.target.getId()) return;
        var resolving = pending.target.getGame().getStack().getResolvingAbility();
        if (resolving != null && ownsPayment(resolving) && event.source().getId() == resolving.getHostCard().getId()) {
            pending.damageDealt = true;
        }
    }

    @Override public Boolean confirmTrigger(ComboPilot pilot, WrappedAbility ability) {
        if (!recipe.damage() || pending == null || !pending.paid || ability.getDecider() != pilot.getPlayer()
                || ability.getTrigger() == null || ability.getApi() != ApiType.Untap
                || !ability.getHostCard().getName().equals(recipe.outlet())
                || !stationUntap(ability.getTrigger())) return null;
        return ability.getHostCard().isTapped();
    }

    private void observeAssembly(ComboPilot pilot, Map<String, Card> board) {
        if (!observedAvailability) {
            var position = new ComboSetup.Position(pilot.getPlayer(), board);
            if (plan().pieces().stream().allMatch(piece -> board.containsKey(piece.name())
                    || position.deployable(this, piece.name()) != null)) {
                observedAvailability = true;
                pilot.reportRecipe(plan().id(), ComboPilot.Kind.PERSIST_ALL_AVAILABLE, recipe.creature());
            }
        }
        if (!observedAssembly && plan().pieces().stream().allMatch(piece -> board.containsKey(piece.name()))) {
            observedAssembly = true;
            pilot.reportRecipe(plan().id(), ComboPilot.Kind.PERSIST_ASSEMBLED, recipe.creature());
        }
    }

    void reportGameEnd(ComboPilot pilot) {
        for (var target : emptiedLibraries) {
            var outcome = target.getOutcome();
            if (outcome != null && outcome.lossState == GameLossReason.Milled) {
                // This is temporal evidence, not attribution: the library could have been refilled.
                pilot.reportRecipe(plan().id(), ComboPilot.Kind.PERSIST_FAILED_DRAW_AFTER_MILL, target.getName());
            }
        }
    }

    @Override public SpellAbility prepareDeployment(ComboPilot pilot, ComboSetup.Position position, Card card) {
        boolean creature = card.getName().equals(recipe.creature());
        if (creature && (!position.board().containsKey(recipe.support()) || !position.board().containsKey(recipe.outlet()))) {
            return null;
        }
        var spell = ComboSetup.Coordinated.super.prepareDeployment(pilot, position, card);
        if (spell == null) return null;
        var cost = spell.getPayCosts();
        // Leave the actual discard to Forge, but don't offer it if hand contains only recipe pieces.
        if (!cost.isOnlyManaCost() && (!creature || cost.getCostParts().stream().anyMatch(part ->
                !(part instanceof forge.game.cost.CostPartMana)
                        && !(part instanceof CostDiscard discard && "1".equals(discard.getAmount())
                        && "Card".equals(discard.getType())))
                || position.hand().keySet().stream().allMatch(n -> plan().pieces().stream().anyMatch(p -> p.name().equals(n)))
                || !forge.ai.ComputerUtilCost.canPayCost(spell, pilot.getPlayer(), false))) return null;
        return spell;
    }

    private static boolean readyCreature(Card card, Player player) {
        return card != null && card.getController() == player && card.getOwner() == player
                && card.isCreature() && !card.isToken() && !card.isCommander() && !card.isUnearthed()
                && card.hasKeyword(Keyword.PERSIST) && card.getCounters(CounterEnumType.M1M1) == 0
                && card.getNetPower() > 0 && card.canReceiveCounters(CounterEnumType.P1P1, Map.<AbilityKey, Object>of());
    }

    private static boolean counterSupport(Card support, Card creature) {
        for (var trigger : support.getTriggers()) {
            var sa = trigger.getOverridingAbility();
            if (!trigger.isSuppressed() && trigger.getMode() == TriggerType.ChangesZone
                    && "Battlefield".equals(trigger.getParam("Destination"))
                    && Set.of("Creature.YouCtrl+Other", "Creature.Other+YouCtrl").contains(trigger.getParamOrDefault("ValidCard", ""))
                    && sa != null && sa.getApi() == ApiType.PutCounter && !sa.usesTargeting()
                    && sa.getSubAbility() == null && "P1P1".equals(sa.getParam("CounterType"))
                    && Set.of("TriggeredCardLKICopy", "TriggeredCardLKICopy & Self").contains(sa.getParamOrDefault("Defined", ""))
                    && "1".equals(sa.getParamOrDefault("CounterNum", "1"))) return true;
        }
        for (var replacement : support.getReplacementEffects()) {
            var sa = replacement.getOverridingAbility();
            if (!replacement.isSuppressed() && replacement.getMode() == ReplacementType.Moved
                    && "Battlefield".equals(replacement.getParam("Destination"))
                    && "Creature.Angel+YouCtrl+Other".equals(replacement.getParam("ValidCard"))
                    && (creature == null || creature.getType().hasCreatureType("Angel"))
                    && sa != null && sa.getApi() == ApiType.PutCounter && sa.hasParam("ETB")
                    && "ReplacedCard".equals(sa.getParam("Defined")) && "P1P1".equals(sa.getParam("CounterType"))
                    && "Count$Valid Angel.YouCtrl".equals(support.getSVar(sa.getParamOrDefault("CounterNum", "")))) return true;
        }
        return false;
    }

    private SpellAbility outletAbility(Card outlet) {
        if (recipe.damage()) {
            var ability = ManaLoopPilot.find(outlet, ApiType.DealDamage);
            return ManaLoopPilot.damageShape(ability) && "Any".equals(ability.getParam("ValidTgts"))
                    && sacrificeOnly(ability.getPayCosts()) && outlet.getTriggers().stream().anyMatch(PersistMillLine::stationUntap)
                    ? ability : null;
        }
        var ability = ManaLoopPilot.find(outlet, ApiType.Mill);
        return ability != null && ability.getSubAbility() == null && ability.usesTargeting()
                && ability.getMapParams().keySet().stream().allMatch(MILL_PARAMS::contains)
                && "Player".equals(ability.getParam("ValidTgts"))
                && "Sacrificed$CardPower".equals(outlet.getSVar(ability.getParamOrDefault("NumCards", "")))
                && sacrificeOnly(ability.getPayCosts()) ? ability : null;
    }

    private static boolean stationUntap(forge.game.trigger.Trigger trigger) {
        var ability = trigger.getOverridingAbility();
        return !trigger.isSuppressed() && trigger.getMode() == TriggerType.ChangesZone
                && "Battlefield".equals(trigger.getParam("Destination")) && "Creature".equals(trigger.getParam("ValidCard"))
                && ability != null && ability.getApi() == ApiType.Untap && "Self".equals(ability.getParam("Defined"))
                && !ability.usesTargeting() && ability.getSubAbility() == null;
    }

    private boolean sacrificeOnly(forge.game.cost.Cost cost) {
        var nonMana = cost.getCostParts().stream().filter(part -> !(part instanceof forge.game.cost.CostPartMana)).toList();
        return nonMana.size() == (recipe.damage() ? 2 : 1) && cost.getTotalMana().isZero()
                && (!recipe.damage() || nonMana.stream().anyMatch(CostTap.class::isInstance))
                && nonMana.stream().anyMatch(p -> p instanceof CostSacrifice sacrifice
                && "1".equals(sacrifice.getAmount()) && "Creature".equals(sacrifice.getType()));
    }

    private boolean freeSacrifice(SpellAbility ability, Player player) {
        var cost = CostAdjustment.adjust(ability.getPayCosts(), ability, true);
        if (!sacrificeOnly(cost)) return false;
        var mana = new ManaCostBeingPaid(cost.getTotalMana());
        CostAdjustment.adjust(mana, ability, player, null, true, false);
        return mana.isPaid();
    }

    private static boolean damageTarget(Player target, int remaining) {
        return target.getLife() > 0 && target.getLife() <= Math.min(remaining, MAX_DAMAGE_PER_OPPONENT) && target.canLoseLife()
                && !target.cantLose() && !target.cantLoseForZeroOrLessLife();
    }

    private static Card interferingPermanent(Player player, Card creature) {
        for (Card card : player.getGame().getCardsIn(List.of(ZoneType.Battlefield, ZoneType.Command))) {
            if (card.isPhasedOut()) continue;
            if (card.getStaticAbilities().stream().anyMatch(sa -> sa.checkConditions(StaticAbilityMode.DisableTriggers))) {
                return card;
            }
            for (var replacement : card.getReplacementEffects()) {
                // Screen for replacements that can affect this sacrifice, not other cards' deaths.
                // Forge still applies the full replacement and trigger rules at resolution.
                if (!replacement.isSuppressed() && replacement.getMode() == ReplacementType.Moved
                        && replacement.getParamOrDefault("Destination", "").contains("Graveyard")
                        && (!replacement.hasParam("Origin")
                        || ZoneType.listValueOf(replacement.getParam("Origin")).contains(ZoneType.Battlefield))
                        && (creature == null ? !replacement.hasParam("ValidCard")
                        : replacement.matchesValidParam("ValidCard", creature))) return card;
            }
        }
        return null;
    }

    private static int librarySize(Player player) {
        return player.getCardsIn(ZoneType.Library).size();
    }
}
