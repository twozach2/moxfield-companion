package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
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
import forge.game.staticability.StaticAbilityMode;
import forge.game.trigger.TriggerType;
import forge.game.trigger.WrappedAbility;
import forge.game.zone.ZoneType;

import java.util.List;
import java.util.Map;
import java.util.Set;

/** Repeat a real, free sacrifice and persist return only while it is making measurable progress. */
final class PersistMillLine implements ComboLine, ScopedSacrifice {
    private static final int MAX_CYCLES = 48;
    private static final Set<String> MILL_PARAMS = Set.of("AB", "Cost", "NumCards", "ValidTgts", "SpellDescription");

    record Recipe(ComboPlan plan, boolean extendedTutors, boolean damage) {
        String creature() { return plan.pieces().get(0).name(); }
        String support() { return plan.pieces().get(1).name(); }
        String outlet() { return plan.pieces().get(2).name(); }
    }

    private final Recipe recipe;
    private final Set<String> deployments = new java.util.HashSet<>();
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
        boolean interrupted;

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
    }

    @Override public ComboPlan plan() { return recipe.plan(); }

    boolean extendedTutors() { return recipe.extendedTutors(); }

    String tutorMissing(ComboPilot pilot) {
        if (!mayAssemble(pilot, true)) return null;
        var battlefield = pilot.namesIn(ZoneType.Battlefield);
        if (pilot.namesIn(ZoneType.Command).contains(recipe.support())) battlefield.add(recipe.support());
        var missing = plan().missingPiece(pilot.namesIn(ZoneType.Hand), battlefield);
        // A dead or exiled piece is not a valid library target; leave recursion to stock.
        return missing == null || pilot.namesIn(ZoneType.Graveyard).contains(missing)
                || pilot.getPlayer().getCardsIn(ZoneType.Exile).stream()
                .anyMatch(card -> !card.isFaceDown() && card.getName().equals(missing)) ? null : missing;
    }

    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        return ability.isSpell() ? ComboPilot.Kind.PERSIST_DEPLOY : ComboPilot.Kind.PERSIST_SACRIFICE;
    }

    @Override public boolean mayAssemble(ComboPilot pilot) {
        return mayAssemble(pilot, false);
    }

    private boolean mayAssemble(ComboPilot pilot, boolean allowCommandSupport) {
        Player player = pilot.getPlayer();
        if (hasInterference(player)) return false;
        var board = ManaLoopPilot.battlefield(player);
        var hand = ManaLoopAssembly.hand(player);
        var creature = board.getOrDefault(recipe.creature(), hand.get(recipe.creature()));
        var support = board.getOrDefault(recipe.support(), hand.get(recipe.support()));
        var outlet = board.getOrDefault(recipe.outlet(), hand.get(recipe.outlet()));
        // A commander already accessible in the command zone is not a missing tutor target.
        if (support == null && !allowCommandSupport && pilot.namesIn(ZoneType.Command).contains(recipe.support())) return false;
        return (creature == null || creature.hasKeyword(Keyword.PERSIST))
                && (support == null || counterSupport(support, creature))
                && (outlet == null || outletAbility(outlet) != null);
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        Player player = pilot.getPlayer();
        var game = player.getGame();
        var phases = game.getPhaseHandler();
        if (turn != phases.getTurn()) {
            turn = phases.getTurn();
            cycles = 0;
            stopped = false;
            pending = null;
            deployments.clear();
        }
        if (!pilot.isOwnMain() || (pending != null && phase != phases.getPhase())) {
            if (pending != null) stopped = true;
            pending = null;
            return null;
        }
        var stack = game.getStack();
        if (stack.isFrozen() || stack.hasSimultaneousStackEntries()) return null;
        if (!stack.isEmpty()) {
            if (pending != null) {
                for (var entry : stack) {
                    SpellAbility ability = entry.getSpellAbility();
                    // Native persist, counter placement and the returning creature's own ETBs
                    // may run. Any other stack participant ends this turn's guided repetition.
                    if (!ManaLoopEvidence.matches(ability, pending.id)
                            && !(ability.isTrigger() && ability.getActivatingPlayer() == player
                            && (ability.getHostCard().getId() == pending.creature.getId()
                            || (ability.getHostCard().getName().equals(recipe.support())
                            && ability.getApi() == ApiType.PutCounter)
                            || (recipe.damage() && ability.getHostCard().getName().equals(recipe.outlet())
                            && ability.getApi() == ApiType.Untap)))) pending.interrupted = true;
                }
            }
            return null;
        }
        var board = ManaLoopPilot.battlefield(player);
        var creature = board.get(recipe.creature());
        var support = board.get(recipe.support());
        var outlet = board.get(recipe.outlet());
        observeAssembly(pilot, board);
        if (pending != null) {
            var completed = pending;
            pending = null;
            boolean recurred = completed.paid && completed.payoff && completed.returnedByPersist
                    && readyCreature(creature, player)
                    && creature.getId() == completed.creature.getId()
                    && creature.getGameTimestamp() != completed.timestamp
                    && (!recipe.damage() || (outlet != null && !outlet.isTapped()));
            if (recurred) pilot.reportRecipe(plan().id(), ComboPilot.Kind.PERSIST_CYCLE_RESOLVED, recipe.creature());
            stopped = !recurred || completed.interrupted
                    || (recipe.damage() ? completed.target.getLife() : librarySize(completed.target)) != completed.expected;
        }
        if (stopped || cycles >= MAX_CYCLES || hasInterference(player)) return null;
        if (creature == null || outlet == null || support == null) return deploy(pilot, board);
        if (!readyCreature(creature, player) || !counterSupport(support, creature)) return null;
        var original = outletAbility(outlet);
        if (original == null) return null;
        var ability = original.copy(player);
        if (!ability.canPlay() || !ability.checkRestrictions(outlet, player)
                || !creature.canBeSacrificedBy(ability, false) || !freeSacrifice(ability, player)) return null;
        for (Player target : player.getOpponents()) {
            if (target.hasLost() || !ability.canTarget(target)
                    || (recipe.damage() ? !damageTarget(target, MAX_CYCLES - cycles) : librarySize(target) == 0)) continue;
            ability.resetTargets();
            ability.getTargets().add(target);
            if (!ability.isTargetNumberValid()) continue;
            if (!watching) {
                game.subscribeToEvents(this);
                watching = true;
                observer = pilot;
            }
            cycles++;
            phase = phases.getPhase();
            pending = new Cycle(ability, creature, target, recipe.damage());
            return ability;
        }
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
            var hand = pilot.namesIn(ZoneType.Hand);
            if (plan().pieces().stream().allMatch(piece -> board.containsKey(piece.name()) || hand.contains(piece.name())
                    || (piece.name().equals(recipe.support()) && pilot.namesIn(ZoneType.Command).contains(piece.name())))) {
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

    private SpellAbility deploy(ComboPilot pilot, Map<String, Card> board) {
        if (!mayAssemble(pilot)) return null;
        var hand = ManaLoopAssembly.hand(pilot.getPlayer());
        if (plan().pieces().stream().anyMatch(p -> !board.containsKey(p.name()) && !hand.containsKey(p.name()))) return null;
        for (String name : List.of(recipe.support(), recipe.outlet(), recipe.creature())) {
            if (board.containsKey(name) || deployments.contains(name)) continue;
            if (name.equals(recipe.creature()) && (!board.containsKey(recipe.support()) || !board.containsKey(recipe.outlet()))) {
                continue;
            }
            var spell = pilot.castableFromHand(hand.get(name), null);
            if (spell == null) continue;
            var cost = spell.getPayCosts();
            // If a printed extra discard is required, leave the exact discarded card to stock,
            // but do not offer it if the other cards in hand are all recipe pieces.
            if (!cost.isOnlyManaCost()
                    && (!name.equals(recipe.creature()) || cost.getCostParts().stream().anyMatch(part ->
                    !(part instanceof forge.game.cost.CostPartMana)
                            && !(part instanceof CostDiscard discard && "1".equals(discard.getAmount())
                            && "Card".equals(discard.getType())))
                    || hand.keySet().stream().allMatch(n -> plan().pieces().stream().anyMatch(p -> p.name().equals(n)))
                    || !forge.ai.ComputerUtilCost.canPayCost(spell, pilot.getPlayer(), false))) continue;
            deployments.add(name);
            return spell;
        }
        return null;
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
        return target.getLife() > 0 && target.getLife() <= remaining && target.canLoseLife()
                && !target.cantLose() && !target.cantLoseForZeroOrLessLife();
    }

    private static boolean hasInterference(Player player) {
        for (Card card : player.getGame().getCardsIn(List.of(ZoneType.Battlefield, ZoneType.Command))) {
            if (card.isPhasedOut()) continue;
            if (card.getStaticAbilities().stream().anyMatch(sa -> sa.checkConditions(StaticAbilityMode.DisableTriggers))) {
                return true;
            }
            for (var replacement : card.getReplacementEffects()) {
                // Conservatively skip native graveyard replacements before sacrificing. New
                // interference after the offer is handled by the observed cycle checks.
                if (!replacement.isSuppressed() && replacement.getMode() == ReplacementType.Moved
                        && replacement.getParamOrDefault("Destination", "").contains("Graveyard")) return true;
            }
        }
        return false;
    }

    private static int librarySize(Player player) {
        return player.getCardsIn(ZoneType.Library).size();
    }
}
