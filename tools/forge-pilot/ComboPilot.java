package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.LobbyPlayer;
import forge.card.ColorSet;
import forge.ai.AiController;
import forge.ai.ComputerUtilMana;
import forge.ai.ComputerUtilCost;
import forge.ai.LobbyPlayerAi;
import forge.ai.PlayerControllerAi;
import forge.card.ICardFace;
import forge.card.mana.ManaCost;
import forge.card.mana.ManaCostShard;
import forge.game.Game;
import forge.game.GameActionUtil;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CardCollection;
import forge.game.card.CardCollectionView;
import forge.game.card.CardPlayOption;
import forge.game.event.GameEventCardChangeZone;
import forge.game.phase.PhaseType;
import forge.game.player.DelayedReveal;
import forge.game.player.Player;
import forge.game.player.PlayerActionConfirmMode;
import forge.game.spellability.Spell;
import forge.game.spellability.AbilitySub;
import forge.game.spellability.SpellAbility;
import forge.game.zone.ZoneType;
import forge.game.trigger.WrappedAbility;
import forge.game.GameObject;
import forge.game.GameEntity;
import forge.game.cost.Cost;
import forge.util.collect.FCollectionView;
import org.apache.commons.lang3.tuple.ImmutablePair;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;
import java.util.function.Predicate;
import java.util.function.Supplier;

/** Choose among reviewed lines, tutor for a missing piece, otherwise use the stock controller. */
final class ComboPilot extends PlayerControllerAi {
    static final String VERSION = "reviewed-combo-plans-v3";
    static final String TUTOR = "Demonic Tutor";

    enum Kind {
        OFFER_ACTION, NAME_CARD, OFFER_TUTOR, SELECT_TUTOR_TARGET, PLAN_NATIVE_SEARCH_TARGET,
        PLAN_RETAIN_DISCARD, PLAN_RETAIN_SACRIFICE, PLAN_RETAIN_ATTACK, PLAN_RETAIN_BLOCK, PLAN_RETAIN_ACTION,
        RETURN_SWING_HOLD, BLOCKER_BEFORE_REMOVAL,
        PLAN_DRAW_TUTOR_OFFER, PLAN_DRAW_TUTOR_TARGET, PLAN_DRAW_DEPLOY, PLAN_DRAW_ACTIVATE, PLAN_DRAW_FOUND, PLAN_DRAW_ORDER,
        LOOP_ENGINE_SEED_TUTOR, LOOP_ENGINE_TUTOR, LOOP_ENGINE_DEPLOY,
        LOOP_RECOVERY_OFFER, LOOP_RECOVERY_TARGET, LOOP_RECOVERY_CAST, LOOP_RECOVERY_RESOLVED, LOOP_RECOVERY_UPKEEP_RESOLVED,
        LOOP_DEPLOY, LOOP_DEPLOY_RESOLVED,
        LOOP_PREPARE_UNTAP, LOOP_TAP, LOOP_UNTAP, LOOP_FUND_PAYOFF,
        LOOP_PAYOFF, LOOP_PAYOFF_RESOLVED, RECAST_DEPLOY, RECAST_ATTACH, RECAST_DRAW, RECAST_CAST,
        RECAST_SAVE_TOP, RECAST_TOP_ORDER, RECAST_RECOVERY,
        RECAST_ON_STACK, RECAST_CYCLE_RESOLVED, RECAST_FIZZLED, RECAST_RESOLVED_WITHOUT_RETURN,
        RECAST_REMOVED_FROM_STACK, RECAST_STACK_ENTRY_UNOBSERVED, RECAST_RESOLUTION_UNOBSERVED,
        RECAST_PAYOFF, RECAST_PAYOFF_RESOLVED,
        PERSIST_ALL_AVAILABLE, PERSIST_ASSEMBLED, PERSIST_DEPLOY, PERSIST_SACRIFICE, PERSIST_CYCLE_RESOLVED,
        PERSIST_LIBRARY_EMPTIED, PERSIST_FAILED_DRAW_AFTER_MILL, PERSIST_DAMAGE_RESOLVED,
        PERSIST_PAYMENT_UNCONFIRMED, PERSIST_PAYOFF_UNCONFIRMED, PERSIST_RETURN_UNCONFIRMED,
        PERSIST_NOT_REPEATABLE, PERSIST_PAYOFF_CHANGED,
        SAC_DRAIN_DEPLOY, SAC_DRAIN_OFFER, SAC_DRAIN_RESOLVED, SAC_DRAIN_CYCLE_RESOLVED,
        NATIVE_DEPLOY, NATIVE_OFFER, NATIVE_PROGRESS, NATIVE_PAYOFF_RESOLVED
    }
    record Decision(String planId, Kind kind, String card) {}

    record Registration(ComboPlan plan, Supplier<ComboLine> factory) {
        ComboLine createLine() {
            ComboLine line = factory.get();
            if (!line.plan().equals(plan)) throw new IllegalStateException("wrong executor for " + plan.id());
            return line;
        }
    }

    /** Explicit order is the tiebreak when several eligible plans can use the same tutor. */
    static List<Registration> reviewedPlans(String absentName) {
        return List.of(
                new Registration(OracleConsultationPilot.PLAN, () -> new OracleConsultationPilot(absentName)),
                new Registration(PainterGrindstoneLine.PLAN, PainterGrindstoneLine::new));
    }

    static List<Registration> plansFor(Set<String> mainboardNames, String absentName) {
        return reviewedPlans(absentName).stream().filter(registration -> registration.plan().isInDeck(mainboardNames))
                .toList();
    }

    static final String STOCK_FIRST_PERSIST_NATIVE_VERSION = "stock-first-persist-native-v53";
    static final String STOCK_FIRST_FINISH_VERSION = "stock-first-finish-v47";
    static final String STOCK_FIRST_MANA_VERSION = "stock-first-mana-tutor-v49";
    static final String STOCK_FIRST_RECAST_FINISH_VERSION = "stock-first-recast-finish-v57";
    static final String STOCK_FIRST_RECAST_DEVELOPMENT_VERSION = "stock-first-recast-development-v58";

    private final boolean stockFirst;
    private final boolean developRecast;
    private final List<ComboLine> lines;
    private final ManaLoopPilot manaLoops;
    private final ComboSetup setup;
    private final ComboCoordinator coordinator;
    private SpellAbility keepLook;
    private final ManaLoopEvidence loopEvidence;
    private final RecastEvidence recastEvidence;
    private final List<PersistMillLine> persistLines;
    private final PersistMillLine returnSwingPlan;
    private final PersistMillLine blockerBeforeRemovalPlan;
    private final List<ScopedSacrifice> sacrificeLines;
    private final AiController sacrificeDecider;
    private final Consumer<Decision> trace;
    private final PilotProgress progress;

    private ComboPilot(Game game, Player player, LobbyPlayer lobby, List<ComboLine> lines, List<ManaLoopRecipe> recipes,
                       Consumer<Decision> trace, PilotProgress progress, boolean stockFirst) {
        super(game, player, lobby);
        this.stockFirst = stockFirst;
        this.developRecast = stockFirst && recipes.isEmpty() && !lines.isEmpty()
                && lines.stream().allMatch(line -> line instanceof TopRecastLine recast && recast.supportsStockFirstTutor());
        this.lines = List.copyOf(lines);
        this.trace = trace;
        this.progress = progress;
        this.manaLoops = new ManaLoopPilot(recipes, trace, progress, stockFirst);
        this.setup = new ComboSetup(this.lines, recipes, manaLoops, progress);
        this.coordinator = setup.coordinator;
        this.loopEvidence = recipes.isEmpty() ? null : new ManaLoopEvidence(player, game, trace);
        this.recastEvidence = lines.stream().anyMatch(TopRecastLine.class::isInstance)
                ? new RecastEvidence(player, game, trace) : null;
        this.persistLines = lines.stream().filter(PersistMillLine.class::isInstance)
                .map(PersistMillLine.class::cast).toList();
        boolean blockerFirst = stockFirst && Boolean.getBoolean(BlockerBeforeRemoval.PROPERTY);
        boolean returnSwing = stockFirst && !blockerFirst && Boolean.getBoolean(ReturnSwing.PROPERTY);
        var combatPlan = blockerFirst || returnSwing
                ? persistLines.stream().filter(line -> line.damageOutlet() != null).findFirst().orElse(null) : null;
        this.blockerBeforeRemovalPlan = blockerFirst ? combatPlan : null;
        this.returnSwingPlan = returnSwing ? combatPlan : null;
        this.sacrificeLines = lines.stream().filter(ScopedSacrifice.class::isInstance)
                .map(ScopedSacrifice.class::cast).toList();
        AiController stock = super.getAi();
        this.sacrificeDecider = sacrificeLines.isEmpty() ? null : new AiController(player, game) {
            @Override
            public CardCollectionView chooseSacrificeType(String type, SpellAbility ability, boolean effect,
                                                           int count, CardCollectionView excluded) {
                if (player.getController() == ComboPilot.this) {
                    for (var line : sacrificeLines) {
                        if (line.ownsPayment(ability)) {
                            return line.selectSacrifice(player, ability, type, effect, count, excluded);
                        }
                    }
                }
                return stock.chooseSacrificeType(type, ability, effect, count, excluded);
            }
        };
        if (progress != null) game.subscribeToEvents(this);
    }

    @Override
    public boolean chooseTargetsFor(SpellAbility ability) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                var choice = line.chooseTargets(this, ability);
                if (choice != null) return choice;
            }
        }
        return super.chooseTargetsFor(ability);
    }

    @Override
    public AiController getAi() {
        // Pinned Forge's AiCostDecision calls getAi().chooseSacrificeType directly.
        // Expose the selector only while Forge is paying costs for the offered activation.
        var stack = getPlayer().getGame().getStack();
        return sacrificeDecider != null && stack.isFrozen()
                && sacrificeLines.stream().anyMatch(ScopedSacrifice::awaitingPayment)
                ? sacrificeDecider : super.getAi();
    }

    @Override
    public CardCollectionView chooseCardsForEffect(CardCollectionView options, SpellAbility ability, String title,
                                                   int min, int max, boolean optional, Map<String, Object> params) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (line instanceof BlinkManaLine blink) {
                    var cards = blink.chooseUntaps(this, options, ability, min, max);
                    if (cards != null) return cards;
                }
            }
        }
        return super.chooseCardsForEffect(options, ability, title, min, max, optional, params);
    }

    @Override
    public CardCollectionView orderMoveToZoneList(CardCollectionView cards, ZoneType destination, SpellAbility ability) {
        var stock = super.orderMoveToZoneList(cards, destination, ability);
        var player = getPlayer();
        if (stockFirst || destination != ZoneType.Library || ability == null || ability.getApi() != ApiType.RearrangeTopOfLibrary
                || player.getController() != this || ability.getActivatingPlayer() != player
                || ability.usesTargeting() || !"You".equals(ability.getParam("Defined"))
                || ability.hasParam("RearrangePlayer")) return stock;
        var pick = setup.pickRevealed(this, stock);
        if (ability.hasParam("MayShuffle")) keepLook = pick == null ? null : ability;
        // Forge inserts each returned card at index zero: the last insertion is the next draw.
        if (pick == null || stock.get(stock.size() - 1) == pick.card()) return stock;
        var ordered = new CardCollection(stock);
        ordered.remove(pick.card());
        ordered.add(pick.card());
        pick.report(this, ability);
        return ordered;
    }

    @Override
    public ImmutablePair<CardCollection, CardCollection> arrangeForScry(CardCollection cards) {
        var stock = super.arrangeForScry(cards);
        if (stockFirst || getPlayer().getController() != this) return stock;
        var pick = setup.pickRevealed(this, cards);
        if (pick == null) return stock;
        var top = stock.getLeft();
        if (!top.isEmpty() && top.get(0) == pick.card()) return stock;
        // Scry's returned top list is in draw order, unlike the rearrange hook.
        stock.getRight().remove(pick.card());
        top.remove(pick.card());
        top.add(0, pick.card());
        pick.report(this, null);
        return stock;
    }

    @Override
    public CardCollectionView chooseCardsToDiscardToMaximumHandSize(int count) {
        var stock = super.chooseCardsToDiscardToMaximumHandSize(count);
        var player = getPlayer();
        if (stockFirst || player.getController() != this || !coordinator.enabled() || stock.isEmpty()) return stock;
        var position = new ComboSetup.Position(player);
        coordinator.refresh(this, position, false);
        return coordinator.retainSelection(this, position, stock, player.getCardsIn(ZoneType.Hand),
                (options, n) -> super.getAi().getCardsToDiscard(n, n, options, null), Kind.PLAN_RETAIN_DISCARD);
    }

    boolean isPlanPiece(String name) {
        return lines.stream().anyMatch(line -> line.plan().pieces().stream().anyMatch(p -> p.name().equals(name)))
                || manaLoops.usesPiece(name);
    }

    @Subscribe public void onComboPieceExit(GameEventCardChangeZone event) {
        var from = event.from();
        if (from == null || from.zoneType() != ZoneType.Battlefield || from.player() == null
                || from.player().getId() != getPlayer().getId() || !isPlanPiece(event.card().getName())) return;
        var to = event.to() == null ? null : event.to().zoneType();
        if (to == ZoneType.Battlefield) return;
        var resolving = getPlayer().getGame().getStack().getResolvingAbility();
        progress.onEngineExit(event.card().getName(), to, resolving == null ? null : resolving.getHostCard().getName());
    }

    static LobbyPlayerAi focalSeat(String name, List<Registration> registrations, Consumer<Decision> trace) {
        return focalSeat(name, registrations, List.of(), trace);
    }

    static LobbyPlayerAi focalSeat(String name, List<Registration> registrations, List<ManaLoopRecipe> recipes,
                                   Consumer<Decision> trace) {
        return focalSeat(name, registrations, recipes, trace, null, false);
    }

    static LobbyPlayerAi focalSeat(String name, List<Registration> registrations, List<ManaLoopRecipe> recipes,
                                   Consumer<Decision> trace, PilotProgress progress, boolean stockFirst) {
        var plans = List.copyOf(registrations);
        return new LobbyPlayerAi(name, Set.of()) {
            @Override
            public Player createIngamePlayer(Game game, int id) {
                Player player = new Player(getName(), game, id);
                var lines = plans.stream().map(Registration::createLine).toList();
                player.setFirstController(new ComboPilot(game, player, this, lines, recipes, trace, progress, stockFirst));
                return player;
            }
        };
    }

    @Override
    public List<SpellAbility> chooseSpellAbilityToPlay() {
        var player = getPlayer();
        var game = player.getGame();
        if (player.getController() == this && game.getPhaseHandler().getPriorityPlayer() == player) {
            if (stockFirst) return chooseStockFirst();
            if (recastEvidence != null) recastEvidence.atPriority();
            var position = coordinator.enabled() ? new ComboSetup.Position(player) : null;
            if (position != null) coordinator.refresh(this, position, true);
            for (ComboLine line : lines) {
                if (!coordinator.allows(line) && !(line instanceof ComboSetup.Coordinated goal && goal.continuing())) {
                    continue;
                }
                SpellAbility choice = line.chooseAction(this);
                if (choice != null) {
                    report(line.plan(), line.actionKind(choice), choice.getHostCard().getName());
                    return List.of(choice);
                }
                if (line instanceof TopRecastLine recast && coordinator.isActive(recast)) {
                    SpellAbility save = recast.saveThreatenedTop(this);
                    if (save != null) {
                        report(line.plan(), Kind.RECAST_SAVE_TOP, save.getHostCard().getName());
                        return List.of(save);
                    }
                }
            }
            SpellAbility loop = manaLoops.chooseAction(this, position, coordinator.activeId());
            if (loop != null) return List.of(loop);
            var stack = game.getStack();
            if (stack.isEmpty() && !stack.isFrozen() && !stack.hasSimultaneousStackEntries()
                    && stack.getResolvingAbility() == null) {
                if (position == null) position = new ComboSetup.Position(player);
                var window = setupWindow();
                SpellAbility preparation = switch (window) {
                    case MAIN -> setup.chooseMainSetup(this, position);
                    case UPKEEP, PREVIOUS_END_STEP -> setup.chooseBeforeDraw(this, position, window);
                    case NONE -> null;
                };
                if (preparation != null) return List.of(preparation);
            }
            var stock = setup.preserveTutoredDraw(super.chooseSpellAbilityToPlay());
            return position == null ? stock : coordinator.retainActions(this, position, stock);
        }
        return super.chooseSpellAbilityToPlay();
    }

    private List<SpellAbility> chooseStockFirst() {
        var player = getPlayer();
        var stack = player.getGame().getStack();
        if (recastEvidence != null) recastEvidence.atPriority();
        if (stack.isFrozen() || stack.hasSimultaneousStackEntries() || stack.getResolvingAbility() != null) {
            return super.chooseSpellAbilityToPlay();
        }
        boolean idle = stack.isEmpty();
        var window = setupWindow();
        var position = window == ComboSetup.Window.MAIN ? new ComboSetup.Position(player) : null;
        if (position != null) {
            boolean funding = manaLoops.continuing(this);
            if (funding) {
                var action = manaLoops.chooseAction(this, position, null);
                if (action != null) return List.of(action);
            }
            for (var line : lines) {
                var action = line.chooseStockFirst(this, position, idle);
                if (action == null) continue;
                report(line.plan(), line.actionKind(action), action.getHostCard().getName());
                return List.of(action);
            }
            if (idle && !funding) {
                var action = manaLoops.chooseAction(this, position, null);
                if (action != null) return List.of(action);
            }
            if (idle) {
                var cast = setup.deployStockFirstSearch(this, position);
                if (cast != null) return List.of(cast);
            }
        }
        var stock = super.chooseSpellAbilityToPlay();
        if (!idle || window == ComboSetup.Window.NONE) return stock;
        var search = setup.chooseStockFirstTutor(this, window, stock);
        if (search != null) return List.of(search);
        if (developRecast && position != null && player.getGame().getPhaseHandler().getPhase() == PhaseType.MAIN2
                && (stock == null || stock.isEmpty())) {
            var development = setup.chooseRecastDevelopment(this, position);
            if (development != null) return List.of(development);
        }
        if (window == ComboSetup.Window.MAIN && blockerBeforeRemovalPlan != null && stock != null && stock.size() == 1) {
            var blocker = BlockerBeforeRemoval.choose(player, stock.get(0));
            if (blocker != null) {
                report(blockerBeforeRemovalPlan.plan(), Kind.BLOCKER_BEFORE_REMOVAL, blocker.getHostCard().getName());
                return List.of(blocker);
            }
        }
        return stock;
    }

    boolean stockFirst() { return stockFirst; }

    boolean developsRecast() { return developRecast; }

    ComboSetup.Window setupWindow() {
        if (isOwnMain()) return ComboSetup.Window.MAIN;
        var player = getPlayer();
        var phase = player.getGame().getPhaseHandler();
        if (phase.is(PhaseType.UPKEEP, player)) return ComboSetup.Window.UPKEEP;
        if (phase.getPhase() == PhaseType.END_OF_TURN && phase.getPlayerTurn() != player && phase.getNextTurn() == player) {
            return ComboSetup.Window.PREVIOUS_END_STEP;
        }
        return ComboSetup.Window.NONE;
    }

    boolean isOwnMain() {
        var phase = getPlayer().getGame().getPhaseHandler();
        return phase.getPlayerTurn() == getPlayer()
                && (phase.getPhase() == PhaseType.MAIN1 || phase.getPhase() == PhaseType.MAIN2);
    }

    SpellAbility deploy(ComboSetup.Coordinated goal, Map<String, Card> board) {
        return deploy(goal, new ComboSetup.Position(getPlayer(), board));
    }

    SpellAbility deploy(ComboSetup.Coordinated goal, ComboSetup.Position position) {
        return setup.deploy(this, goal, position);
    }

    SpellAbility fundedRecastTutor(TopRecastLine line, ComboSetup.Position position, String payoff) {
        return setup.fundedRecastTutor(this, position, line, payoff);
    }

    SpellAbility deployFundedPair(ComboSetup.Coordinated goal, SpellAbility first, SpellAbility second) {
        return setup.deployFundedPair(this, goal, first, second);
    }

    @Override
    public Card chooseSingleCardForZoneChange(ZoneType destination, List<ZoneType> origin,
                                              SpellAbility ability, CardCollection choices,
                                              DelayedReveal delayedReveal, String prompt,
                                              boolean optional, Player decider) {
        Player player = getPlayer();
        if (player.getController() == this && decider == player) {
            for (var line : lines) {
                if (line instanceof EtbRepeatLine repeat) {
                    var cards = repeat.exile(this, ability, choices, destination, origin, optional ? 0 : 1);
                    if (cards != null) return cards.isEmpty() ? null : cards.get(0);
                }
            }
        }
        Card selected = setup.selectTutorTarget(this, destination, origin, ability, choices, delayedReveal, decider);
        if (selected != null) return selected;
        return super.chooseSingleCardForZoneChange(
                destination, origin, ability, choices, delayedReveal, prompt, optional, decider);
    }

    @Override
    public Map<Byte, Integer> specifyManaCombo(SpellAbility ability, ColorSet colors, int amount, boolean different) {
        if (!different && getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (line instanceof StaffManaLine staff) {
                    var option = staff.manaChoice(ability, colors, amount);
                    if (option != null) return option;
                }
            }
        }
        return super.specifyManaCombo(ability, colors, amount, different);
    }

    @Override
    public void playSpellAbilityNoStack(SpellAbility ability, boolean mayChooseTargets) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (line instanceof BlinkManaLine blink && blink.declineBlinkSurcharge(this, ability)) return;
            }
        }
        super.playSpellAbilityNoStack(ability, mayChooseTargets);
    }

    @Override
    public <T extends GameEntity> T chooseSingleEntityForEffect(FCollectionView<T> choices, DelayedReveal reveal,
                  SpellAbility ability, String prompt, boolean optional, Player related, Map<String, Object> params) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (line instanceof FiniteStrategyLine finite) {
                    var target = finite.cloneChoice(this, choices, ability);
                    if (target != null) {
                        if (reveal != null) reveal(reveal);
                        return target;
                    }
                }
            }
        }
        return super.chooseSingleEntityForEffect(choices, reveal, ability, prompt, optional, related, params);
    }

    @Override
    public void declareAttackers(Player player, forge.game.combat.Combat combat) {
        boolean focal = player == getPlayer() && player.getController() == this;
        if (focal) {
            for (var line : lines) {
                if (line instanceof SpellCopyLine copy && copy.splitLethalAttacks(this, combat)) return;
            }
        }
        super.declareAttackers(player, combat);
        if (focal && returnSwingPlan != null) {
            for (var held : ReturnSwing.holdbacks(combat)) {
                combat.removeFromCombat(held);
                report(returnSwingPlan.plan(), Kind.RETURN_SWING_HOLD, held.getName());
            }
        } else if (!stockFirst && focal && coordinator.enabled()) {
            var position = new ComboSetup.Position(player);
            coordinator.refresh(this, position, false);
            coordinator.retainContestedAttackers(this, position, combat);
        }
    }

    @Override
    public void declareBlockers(Player player, forge.game.combat.Combat combat) {
        super.declareBlockers(player, combat);
        if (!stockFirst && player == getPlayer() && player.getController() == this && coordinator.enabled()) {
            var position = new ComboSetup.Position(player);
            coordinator.refresh(this, position, false);
            coordinator.retainBlockers(this, position, combat);
        }
    }

    @Override
    public List<Card> exertAttackers(List<Card> attackers) {
        var result = super.exertAttackers(attackers);
        if (getPlayer().getController() == this) {
            for (var line : lines) {
                if (line instanceof TokenCombatLine combat) result = combat.exert(this, attackers, result);
            }
        }
        return result;
    }

    @Override
    public List<AbilitySub> chooseModeForAbility(SpellAbility ability, List<AbilitySub> choices, int min, int max, boolean repeat) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer() && !repeat) {
            for (var line : lines) {
                if (line instanceof SpellCopyLine copy) {
                    var modes = copy.chooseModes(this, ability, choices, min, max);
                    if (modes != null) return modes;
                }
            }
        }
        return super.chooseModeForAbility(ability, choices, min, max, repeat);
    }

    @Override
    public void orderAndPlaySimultaneousSa(List<SpellAbility> abilities) {
        var player = getPlayer();
        List<SpellAbility> stock = null;
        if (!stockFirst && player.getController() == this) {
            boolean guideNative = lines.stream().anyMatch(line ->
                    line instanceof SpellCopyLine || line instanceof EtbRepeatLine || line instanceof EscapeStormLine);
            for (var ability : abilities) {
                if (ability.getActivatingPlayer() != player) continue;
                boolean handled = false;
                if (guideNative) {
                    for (var line : lines) {
                        if (ability.isCopied() && line instanceof SpellCopyLine copy) copy.bindCopy(this, ability);
                        else if (ability.isCopied() && line instanceof EscapeStormLine escape) escape.stormTarget(this, ability);
                        else if ((line instanceof SpellCopyLine copyLine && copyLine.bindTrigger(this, ability))
                                || (line instanceof EtbRepeatLine repeat && repeat.bindTrigger(this, ability))) {
                            forge.ai.ComputerUtil.playStack(ability, player, player.getGame());
                            handled = true;
                            break;
                        }
                    }
                }
                // Stock Forge chooses targets internally when it stacks simultaneous triggers.
                if (handled || (ability instanceof WrappedAbility trigger && !playedByTeammate(trigger)
                        && setup.stackRecoveryTrigger(this, trigger))) {
                    if (stock == null) stock = new ArrayList<>(abilities);
                    stock.remove(ability);
                }
            }
        }
        super.orderAndPlaySimultaneousSa(stock == null ? abilities : stock);
    }

    @Override
    public String chooseSomeType(String kind, SpellAbility ability, java.util.Collection<String> types, boolean optional) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (line instanceof EtbRepeatLine repeat) {
                    var choice = repeat.type(ability, types);
                    if (choice != null) return choice;
                }
            }
        }
        return super.chooseSomeType(kind, ability, types, optional);
    }

    @Override
    public List<Card> chooseCardsForZoneChange(ZoneType destination, List<ZoneType> origin, SpellAbility ability,
            CardCollection choices, int min, int max, DelayedReveal reveal, String prompt, Player decider) {
        if (getPlayer().getController() == this && decider == getPlayer() && max > 0) {
            for (var line : lines) {
                if (line instanceof EtbRepeatLine repeat) {
                    var cards = repeat.exile(this, ability, choices, destination, origin, min);
                    if (cards != null) return cards;
                }
            }
        }
        return super.chooseCardsForZoneChange(destination, origin, ability, choices, min, max, reveal, prompt, decider);
    }

    @Override
    public CardCollectionView choosePermanentsToSacrifice(SpellAbility ability, int min, int max,
                                                           CardCollectionView choices, String message) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (line instanceof LandReplayLine replay) {
                    var cards = replay.sacrifice(this, ability, min, max, choices);
                    if (cards != null) return cards;
                }
            }
        }
        var stock = super.choosePermanentsToSacrifice(ability, min, max, choices, message);
        var player = getPlayer();
        if (stockFirst || player.getController() != this || !coordinator.enabled() || !player.isOpponentOf(ability.getActivatingPlayer())
                || min == 0 || min != max || stock.size() != min || choices.size() <= min) return stock;
        var position = new ComboSetup.Position(player);
        coordinator.refresh(this, position, false);
        return coordinator.retainSelection(this, position, stock, choices,
                (options, n) -> super.choosePermanentsToSacrifice(ability, n, n, options, message), Kind.PLAN_RETAIN_SACRIFICE);
    }

    @Override
    public boolean payCostToPreventEffect(Cost cost, SpellAbility ability, boolean alreadyPaid, FCollectionView<Player> payers) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (line instanceof LandReplayLine replay && replay.declineUpkeep(ability, cost)) return false;
            }
        }
        return super.payCostToPreventEffect(cost, ability, alreadyPaid, payers);
    }

    @Override
    public Map<Card, ManaCostShard> chooseCardsForConvokeOrImprovise(SpellAbility ability, ManaCost cost,
            CardCollectionView untapped, boolean artifacts, boolean creatures, Integer maxReduction) {
        if (artifacts && !creatures && !ability.isCopied() && getPlayer().getController() == this
                && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (!(line instanceof TopRecastLine recast)) continue;
                var reserved = recast.reserveForWhir(ability);
                if (reserved == null || !untapped.contains(reserved)) continue;
                var available = new CardCollection(untapped);
                available.remove(reserved);
                return super.chooseCardsForConvokeOrImprovise(ability, cost, available, artifacts, creatures, maxReduction);
            }
        }
        return super.chooseCardsForConvokeOrImprovise(ability, cost, untapped, artifacts, creatures, maxReduction);
    }

    @Override
    public boolean confirmTrigger(WrappedAbility ability) {
        if (getPlayer().getController() == this) {
            for (var line : lines) {
                var choice = line.confirmTrigger(this, ability);
                if (choice != null) return choice;
            }
            if (!stockFirst) {
                if (setup.declinesSearchTrigger(this, ability)) return false;
                if (setup.confirmsRecovery(this, ability)) return true;
            }
        }
        return super.confirmTrigger(ability);
    }

    @Override
    public boolean confirmAction(SpellAbility ability, PlayerActionConfirmMode mode, String message,
                                 List<String> options, Card card, Map<String, Object> params) {
        if (getPlayer().getController() == this && mode == null && ability != null) {
            if (ability == keepLook) {
                keepLook = null;
                return false;
            }
            for (var line : lines) {
                var choice = line.confirmAction(this, ability);
                if (choice != null) return choice;
            }
        }
        return super.confirmAction(ability, mode, message, options, card, params);
    }

    @Override
    public String chooseCardName(SpellAbility spell, Predicate<ICardFace> allowed, String valid, String message) {
        if (getPlayer().getController() == this) {
            for (ComboLine line : lines) {
                String choice = line.chooseCardName(this, spell, allowed);
                if (choice != null) {
                    report(line.plan(), Kind.NAME_CARD, choice);
                    return choice;
                }
            }
        }
        return super.chooseCardName(spell, allowed, valid, message);
    }

    Set<String> namesIn(ZoneType zone) {
        var names = new HashSet<String>();
        for (Card card : getPlayer().getCardsIn(zone)) {
            if (zone != ZoneType.Battlefield || (card.getController() == getPlayer() && !card.isPhasedOut())) {
                names.add(card.getName());
            }
        }
        return names;
    }

    boolean canPay(SpellAbility ability) {
        return ComputerUtilMana.canPayManaCost(ability, getPlayer(), 0, false);
    }

    SpellAbility castableFromHand(String name) {
        for (Card card : getPlayer().getCardsIn(ZoneType.Hand)) {
            if (!card.getName().equals(name)) continue;
            SpellAbility spell = castableFromHand(card, null);
            if (spell != null) return spell;
        }
        return null;
    }

    SpellAbility castableFromHand(Card card, Card attachTo) {
        return castableFromHand(card, attachTo == null ? null : ApiType.Attach, attachTo);
    }

    SpellAbility castableFromHand(Card card, ApiType api, GameObject target) {
        return castableWithTargets(card, api, target == null ? List.of() : List.of(target));
    }

    Spell castableFromGraveyard(Card card) {
        return castableThroughPermission(card, null);
    }

    Spell castableThroughPermission(Card card, Card reserved) {
        var player = getPlayer();
        for (var option : card.getMayPlay().values()) {
            if (!normalGraveyardCastPermission(option, player)) continue;
            for (var original : card.getSpells()) {
                if (!fixedManaSpell(original) || !(original.copy(player) instanceof Spell spell)) continue;
                spell.setMayPlay(option);
                if (castAllowed(spell, player) && ComboSetup.fundsWithout(player, spell, reserved)) return spell;
            }
        }
        return null;
    }

    static boolean hasFixedCostGraveyardCast(Card card, Player player) {
        return hasNormalGraveyardCastPermission(card, player)
                && card.getSpells().stream().anyMatch(ComboPilot::fixedManaSpell);
    }

    static boolean fixedManaSpell(SpellAbility spell) {
        return spell.isBasicSpell() && !spell.usesTargeting() && !spell.costHasManaX()
                && spell.getPayCosts().isOnlyManaCost();
    }

    static boolean hasNormalGraveyardCastPermission(Card card, Player player) {
        return card.getMayPlay().values().stream().anyMatch(option -> normalGraveyardCastPermission(option, player));
    }

    static boolean normalGraveyardCastPermission(CardPlayOption option, Player player) {
        return option.appliesTo(player) && option.grantsZonePermissions() && option.getAltManaCost() == null
                && option.getPayManaCost() == CardPlayOption.PayManaCost.YES;
    }

    SpellAbility castableFromCommand(Card card) {
        return commandCast(card, false);
    }

    boolean canFundCommanderAfterSearch(Card card) {
        return commandCast(card, true) != null;
    }

    private Spell commandCast(Card card, boolean afterSearch) {
        var player = getPlayer();
        for (var original : card.getSpells()) {
            if (!original.isBasicSpell() || original.usesTargeting() || original.costHasManaX()) continue;
            for (var option : GameActionUtil.getMayPlaySpellOptions(original.copy(player), card, player, false)) {
                // Require the native Commander permission and its normal mana cost, including tax.
                if (!(option instanceof Spell spell) || !spell.isBasicSpell() || spell.getMayPlay() == null
                        || !"Commander Effect".equals(spell.getMayPlay().getHostCard().getName())) continue;
                // A native search is still resolving. Quote the real tax and cast bans
                // now; the normal cast path checks timing when priority returns.
                if (afterSearch ? spell.getPayCosts().isOnlyManaCost() && castAllowedFrom(spell, card, player) && canPay(spell)
                        : canCast(spell)) return spell;
            }
        }
        return null;
    }

    SpellAbility castableWithTargets(Card card, ApiType api, List<? extends GameObject> targets) {
        Player player = getPlayer();
        for (SpellAbility original : card.getSpells()) {
            if (!original.isBasicSpell() || original.usesTargeting() != !targets.isEmpty()
                    || (api != null && original.getApi() != api)
                    || !(original.copy(player) instanceof Spell spell)) continue;
            if (!targets.isEmpty()) {
                if (api == ApiType.Attach && spell.getSubAbility() != null) continue;
                spell.resetTargets();
                for (GameObject target : targets) {
                    if (!spell.canTarget(target)) break;
                    spell.getTargets().add(target);
                }
                if (spell.getTargets().size() != targets.size()) continue;
                if (!spell.isTargetNumberValid()) continue;
            }
            if (canCast(spell)) return spell;
        }
        return null;
    }

    boolean canCast(Spell spell) {
        return castAllowed(spell, getPlayer())
                && (spell.usesTargeting() ? ComputerUtilCost.canPayCost(spell, getPlayer(), false) : canPay(spell));
    }

    static boolean castAllowed(Spell spell, Player player) {
        Card castHost = spell.canPlayFromHost();
        return castHost != null && castAllowedFrom(spell, castHost, player);
    }

    private static boolean castAllowedFrom(Spell spell, Card castHost, Player player) {
        // Forge checks origin-based prohibitions against the cast-from zone it normally
        // sets during casting. A quote must supply and restore that context itself.
        var previousCast = castHost.getCastSA();
        var previousOrigin = castHost.getCastFrom();
        try {
            castHost.setCastFrom(player.getGame().getZoneOf(spell.getHostCard()));
            return spell.checkRestrictions(castHost, player);
        } finally {
            castHost.setCastFrom(previousOrigin);
            castHost.setCastSA(previousCast);
        }
    }

    void watchRecoveryCast(ManaLoopRecipe recipe, SpellAbility spell) {
        loopEvidence.watchRecoveryCast(recipe, spell);
    }

    void watchRecovery(ManaLoopRecipe recipe, SpellAbility ability, Card target, ZoneType destination) {
        loopEvidence.watchRecovery(recipe, ability, target, destination);
    }

    void watchDeployment(ManaLoopRecipe recipe, SpellAbility spell, Card attachTo) {
        loopEvidence.watchDeployment(recipe, spell, attachTo);
    }

    void watchPayoff(ManaLoopRecipe recipe, SpellAbility ability, Player target) {
        loopEvidence.watchPayoff(recipe, ability, target);
    }

    void watchRecast(String recipeId, SpellAbility ability) {
        recastEvidence.watch(recipeId, ability);
    }

    boolean confirmRecastCycle(int offeredId, int spent, boolean free) {
        return recastEvidence.confirmCycle(offeredId, spent, free);
    }

    int freeRecastCapacity() {
        return freeRecastCapacity(0);
    }

    int freeRecastCapacity(int additionalSpent) {
        return recastEvidence.freeCycleCapacity(additionalSpent);
    }

    void watchRecastPayoff(String recipeId, LifeRecastPayoff.Shot shot) {
        recastEvidence.watchPayoff(recipeId, shot);
    }

    boolean recastPayoffResolved(LifeRecastPayoff.Shot shot) {
        return recastEvidence.payoffResolved(shot);
    }

    private void report(ComboPlan plan, Kind kind, String card) {
        reportRecipe(plan.id(), kind, card);
    }

    void reportRecipe(String planId, Kind kind, String card) {
        trace.accept(new Decision(planId, kind, card));
    }

    void reportSetup(ComboPlan plan, ComboSetup.Stage stage, ComboSetup.Status status, String card) {
        if (progress != null) progress.onSetup(plan.id(), stage, status, card);
    }

    void reportRecastRejection(ComboPlan plan, PilotProgress.RecastRejectionKind kind, String card) {
        if (progress != null) progress.onRecastRejection(plan.id(), kind, card);
    }

    void reportGameEnd() {
        if (recastEvidence != null) recastEvidence.finishUnconfirmed();
        for (var line : persistLines) line.reportGameEnd(this);
    }
}
