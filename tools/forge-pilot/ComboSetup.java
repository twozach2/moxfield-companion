package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.StaticData;
import forge.ai.ComputerUtilCost;
import forge.ai.ComputerUtilMana;
import forge.card.mana.ManaCost;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CardCollection;
import forge.game.card.CardCollectionView;
import forge.game.card.CardFactory;
import forge.game.cost.CostTap;
import forge.game.event.GameEventCardChangeZone;
import forge.game.event.GameEventShuffle;
import forge.game.mana.ManaCostBeingPaid;
import forge.game.player.DelayedReveal;
import forge.game.player.Player;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbilityMode;
import forge.game.trigger.WrappedAbility;
import forge.game.zone.ZoneType;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

/** Shared setup for reviewed goals. Never inspects cards in an unrevealed library. */
final class ComboSetup {
    enum Window { NONE, MAIN, UPKEEP, PREVIOUS_END_STEP }
    enum Stage { DEPLOY, TUTOR, FUND, PLAN, EXECUTE }
    enum Move {
        NONE, SEED, ADVANCE, TUTOR_FINISH, RECOVER_PAYOFF, EXECUTE;

        int rank() { return this == TUTOR_FINISH ? ADVANCE.ordinal() : ordinal(); }
    }
    enum Status {
        MISSING_PIECE, BLOCKED, NO_TARGET, NO_LEGAL_ACTION,
        OFFERED, PARTIAL_OFFERED, SEED_OFFERED, ENGINE_OFFERED, ENGINE_SEED_OFFERED, GRAVEYARD_CAST_OFFERED, TARGET_UNAVAILABLE,
        TARGET_SELECTED, PARTIAL_TARGET_SELECTED, SEED_TARGET_SELECTED, ENGINE_TARGET_SELECTED, ENGINE_SEED_TARGET_SELECTED,
        UNSUPPORTED_COST_MODIFIER, UNSUPPORTED_MANA_POOL, ENGINE_ACTION_UNAVAILABLE,
        PAYOFF_ACTION_UNAVAILABLE, NO_LETHAL_TARGET, PRODUCER_TAPPED, PRE_UNTAP_UNPAYABLE,
        PAYOFF_ALREADY_PAYABLE, INSUFFICIENT_PROJECTED_MANA, PLAN_INVALIDATED, STACK_INTERRUPTED,
        PLAN_SEEK, PLAN_RECOVER, PLAN_DEPLOY, PLAN_READY, PLAN_RESTRICTED, PLAN_INACCESSIBLE,
        PLAN_NO_ANCHOR, PLAN_SUPERSEDED, PERSIST_COUNTER_PRESENT, DRAW_SOURCE_OFFERED, DRAW_SOURCE_SELECTED
    }

    private enum Search { SEED, ADVANCE, FINISH }

    private record TutorChoice(List<String> targets, Search step, List<String> libraryPieces) {
        private static final TutorChoice NONE = new TutorChoice(List.of(), Search.FINISH, List.of());

        static TutorChoice direct(String target) {
            return target == null ? NONE : new TutorChoice(List.of(target), Search.FINISH, List.of());
        }

        boolean canDraw() { return step != Search.SEED && !libraryPieces.isEmpty(); }
    }

    interface Goal {
        String setupId();
        default TutorProfile tutorProfile() { return TutorProfile.STANDARD; }
        default String tutorTarget(ComboPilot pilot, Position position) { return null; }
    }

    interface Coordinated extends Goal {
        List<String> deploymentOrder();
        boolean canPursue(ComboPilot pilot, Position position);
        default List<String> tutorOrder() { return deploymentOrder(); }
        default boolean tutorLast(String name) { return false; }
        default boolean canSeed() { return true; }
        default boolean canSearch(ComboPilot pilot, Position position) { return canPursue(pilot, position); }
        default Object deploymentScope() { return this; }
        default boolean deployBeforeComplete(String name) { return false; }
        default boolean commandSupport(String name) { return false; }
        default boolean supportsNativeGraveyardDeployment() { return false; }
        default SpellAbility prepareDeployment(ComboPilot pilot, Position position, Card card) {
            if (card.isInZone(ZoneType.Command)) return pilot.castableFromCommand(card);
            if (card.isInZone(ZoneType.Graveyard)) return pilot.castableFromGraveyard(card);
            return pilot.castableFromHand(card, null);
        }
        default void onDeploymentOffered(ComboPilot pilot, SpellAbility cast, boolean partial) { }
        default boolean canRecover(Position position, Card buried) { return false; }
        default boolean readyFromHand(Card card) { return false; }
        default boolean readyFromGraveyard(ComboPilot pilot, Card card) { return false; }
        default Card reserveMana(Position position) { return null; }
        default boolean movesReservedHost(SpellAbility ability) { return false; }
        default boolean continuing() { return false; }
        default boolean canDeployNow(ComboPilot pilot) { return true; }
        default Move executableMove(ComboPilot pilot, Position position) { return Move.NONE; }
        default Move accessMove(ComboPilot pilot, Position position) { return Move.NONE; }
    }

    static final class Position {
        private final Player player;
        private Map<String, Card> board;
        private Map<String, Card> hand;
        private Map<String, Card> graveyard;
        private Set<String> faceUpExile;
        private boolean drawQuoted;
        private SpellAbility drawOffer;

        Position(Player player) { this(player, null); }

        Position(Player player, Map<String, Card> board) {
            this.player = player;
            this.board = board;
        }

        Player player() { return player; }

        SpellAbility drawOffer(ComboPilot pilot, ComboDrawAccess access) {
            if (!drawQuoted) {
                drawOffer = access.prepare(pilot, this);
                drawQuoted = true;
            }
            return drawOffer;
        }

        Map<String, Card> board() {
            if (board == null) board = ManaLoopPilot.battlefield(player);
            return board;
        }

        Map<String, Card> hand() {
            if (hand == null) hand = ManaLoopAssembly.hand(player);
            return hand;
        }

        Map<String, Card> graveyard() {
            if (graveyard == null) {
                var cards = player.getCardsIn(ZoneType.Graveyard);
                if (cards.isEmpty()) graveyard = Map.of();
                else {
                    graveyard = new HashMap<>();
                    for (Card card : cards) {
                        if (card.getOwner() == player) {
                            graveyard.merge(card.getName(), card, (a, b) -> a.getId() < b.getId() ? a : b);
                        }
                    }
                }
            }
            return graveyard;
        }

        Card visible(String name) {
            var permanent = board().get(name);
            return permanent != null ? permanent : hand().get(name);
        }

        Card commander(Coordinated goal, String name) {
            if (!goal.commandSupport(name)) return null;
            // Forge's registered commander can still reference an earlier incarnation.
            for (var card : player.getCardsIn(ZoneType.Command)) {
                if (card.isCommander() && card.getName().equals(name)) return card;
            }
            return null;
        }

        Card deployable(Coordinated goal, String name) {
            var held = hand().get(name);
            if (held != null) return held;
            var commander = commander(goal, name);
            if (commander != null || !goal.supportsNativeGraveyardDeployment()) return commander;
            var buried = graveyard().get(name);
            return buried != null && buried.isPermanent() && !buried.isLand()
                    && ComboPilot.hasFixedCostGraveyardCast(buried, player) ? buried : null;
        }

        boolean isFaceUpInExile(String name) {
            if (faceUpExile == null) {
                var exiled = player.getCardsIn(ZoneType.Exile);
                faceUpExile = exiled.isEmpty() ? Set.of() : new HashSet<>();
                for (var card : exiled) {
                    if (card.getOwner() == player && !card.isFaceDown()) faceUpExile.add(card.getName());
                }
            }
            return faceUpExile.contains(name);
        }

        boolean hasTutor() {
            if (hand != null) {
                for (String name : SPELL_TUTOR_NAMES) if (hand.containsKey(name)) return true;
            } else {
                for (var card : player.getCardsIn(ZoneType.Hand)) {
                    if (SPELL_TUTOR_NAMES.contains(card.getName())) return true;
                }
            }
            if (board != null) return board.containsKey(Tutor.FAIR.name);
            for (var card : player.getCardsIn(ZoneType.Battlefield)) {
                if (Tutor.FAIR.name.equals(card.getName()) && card.getController() == player
                        && !card.isFaceDown() && !card.isPhasedOut()) return true;
            }
            return false;
        }
    }

    private enum Tutor {
        DEMONIC(ComboPilot.TUTOR, ZoneType.Hand, "Card", 0),
        FABRICATE("Fabricate", ZoneType.Hand, "Artifact", 0),
        GRIM("Grim Tutor", ZoneType.Hand, "Card", 3),
        ENLIGHTENED("Enlightened Tutor", ZoneType.Library, "Artifact,Enchantment", 0),
        WORLDLY("Worldly Tutor", ZoneType.Library, "Creature", 0),
        VAMPIRIC("Vampiric Tutor", ZoneType.Library, "Card", 2),
        FAIR("Inventors' Fair", ZoneType.Hand, "Artifact", 0);

        final String name;
        final ZoneType destination;
        final String changeType;
        final int lifeLoss;

        Tutor(String name, ZoneType destination, String changeType, int lifeLoss) {
            this.name = name;
            this.destination = destination;
            this.changeType = changeType;
            this.lifeLoss = lifeLoss;
        }

        boolean matches(SpellAbility spell) {
            if (spell.getApi() != ApiType.ChangeZone || !spell.getHostCard().getName().equals(name)
                    || !"Library".equals(spell.getParam("Origin"))
                    || !destination.name().equals(spell.getParam("Destination"))
                    || !changeType.equals(spell.getParam("ChangeType"))
                    || spell.usesTargeting() || !"1".equals(spell.getParamOrDefault("ChangeNum", "1"))
                    || (destination == ZoneType.Library && !"0".equals(spell.getParam("LibraryPosition")))) return false;
            var sub = spell.getSubAbility();
            return lifeLoss == 0 ? sub == null : sub != null && sub.getApi() == ApiType.LoseLife
                    && Integer.toString(lifeLoss).equals(sub.getParam("LifeAmount")) && sub.getSubAbility() == null;
        }

        boolean accepts(String piece) {
            if ("Card".equals(changeType)) return true;
            var face = StaticData.instance().getCommonCards().getFaceByName(piece);
            if (face == null) return false;
            var type = face.getType();
            return switch (changeType) {
                case "Artifact" -> type.isArtifact();
                case "Creature" -> type.isCreature();
                case "Artifact,Enchantment" -> type.isArtifact() || type.isEnchantment();
                default -> false;
            };
        }

        Card source(Position position) {
            return this == FAIR ? position.board().get(name) : position.hand().get(name);
        }

        SpellAbility prepare(ComboPilot pilot, Card card) {
            if (this != FAIR) {
                var spell = pilot.castableFromHand(card, null);
                return spell != null && matches(spell) ? spell : null;
            }
            var player = pilot.getPlayer();
            for (var original : card.getSpellAbilities()) {
                if (!original.isActivatedAbility() || !matches(original)) continue;
                var action = original.copy(player);
                if (action.canPlay() && action.checkRestrictions(card, player)
                        && ComputerUtilCost.canPayCost(action, player, false) && pilot.canPay(action)) return action;
            }
            return null;
        }

        boolean instantSpeed() {
            return this == ENLIGHTENED || this == WORLDLY || this == VAMPIRIC || this == FAIR;
        }

        boolean canStart(Player player) {
            if (destination == ZoneType.Library && (!player.canDraw() || player.getCardsIn(ZoneType.Library).isEmpty()
                    || player.getLife() <= lifeLoss)) return false;
            // Grim Tutor's two black symbols can each cost two life with K'rrik.
            return this != GRIM || LifeRecastPayoff.hasLifeToStart(player, lifeLoss + 4);
        }
    }

    private static final Set<String> SPELL_TUTOR_NAMES = Arrays.stream(Tutor.values())
            .filter(tutor -> tutor != Tutor.FAIR).map(tutor -> tutor.name)
            .collect(Collectors.toUnmodifiableSet());

    enum TutorProfile {
        STANDARD(Tutor.DEMONIC),
        ORACLE_FINISH(Tutor.DEMONIC, Tutor.WORLDLY),
        MANA_LOOP(Tutor.DEMONIC, Tutor.FABRICATE, Tutor.WORLDLY, Tutor.FAIR),
        RECAST(Tutor.DEMONIC, Tutor.FABRICATE, Tutor.ENLIGHTENED, Tutor.FAIR),
        LIFE_RECAST(Tutor.DEMONIC, Tutor.GRIM, Tutor.FAIR),
        PERSIST(Tutor.DEMONIC, Tutor.ENLIGHTENED, Tutor.WORLDLY, Tutor.VAMPIRIC, Tutor.FAIR);

        private final List<Tutor> tutors;

        TutorProfile(Tutor... tutors) { this.tutors = List.of(tutors); }
    }

    private record TutorOffer(SpellAbility spell, Tutor tutor, Goal goal, TutorChoice choice, String preferred,
                              boolean draw) {
        boolean finishes() { return !draw && choice.step() == Search.FINISH; }

        boolean betterSetupThan(TutorOffer other) {
            return draw != other.draw ? draw : choice.step().compareTo(other.choice.step()) > 0;
        }
    }

    private final List<ManaLoopAssembly> mana;
    private final ManaLoopRecovery recovery;
    private final ComboDrawAccess drawAccess = new ComboDrawAccess();
    private final List<Goal> goals;
    private final List<Coordinated> coordinated;
    private final boolean stockFirstRecastSearch;
    private final boolean stockFirstPersistSearch;
    private final ManaLoopPilot manaLoops;
    private final PilotProgress progress;
    final ComboCoordinator coordinator;
    private final Map<Object, Set<String>> deployments = new HashMap<>();
    private int deploymentTurn = -1;
    private int tutorTurn = -1;
    private final Set<Integer> offeredTutors = new HashSet<>();
    private record DrawReservation(Player player, int cardId, int searchId) {}

    private int topSearchTurn = -1;
    private boolean watchingReservation;
    private DrawReservation reservedDraw;
    private DrawReservation pendingRecovery;
    private TutorOffer pendingTutor;
    private record StockFirstSearch(Coordinated goal, int cardId, int finalTurn) {}
    private StockFirstSearch stockFirstSearch;

    ComboSetup(List<ComboLine> lines, List<ManaLoopRecipe> recipes, ManaLoopPilot manaLoops, PilotProgress progress) {
        this.progress = progress;
        this.manaLoops = manaLoops;
        mana = recipes.stream().map(ManaLoopAssembly::new).toList();
        recovery = new ManaLoopRecovery(recipes);
        var ordered = new ArrayList<Goal>(lines.size() + mana.size());
        ordered.addAll(lines);
        ordered.addAll(mana);
        goals = List.copyOf(ordered);
        coordinated = goals.stream().filter(Coordinated.class::isInstance).map(Coordinated.class::cast).toList();
        stockFirstRecastSearch = lines.stream().anyMatch(line -> line instanceof TopRecastLine recast && recast.supportsStockFirstTutor());
        stockFirstPersistSearch = lines.stream().anyMatch(PersistMillLine.class::isInstance);
        coordinator = new ComboCoordinator(this, coordinated, progress);
    }

    boolean continuing(ComboPilot pilot, Coordinated goal) {
        return goal.continuing() || (goal instanceof ManaLoopAssembly && manaLoops.continuing(pilot, goal.setupId()));
    }

    Move nextMove(ComboPilot pilot, Position position, Coordinated goal, boolean ready, Window window) {
        String id = goal.setupId();
        if (window == Window.UPKEEP && reservedDraw == null && goal instanceof ManaLoopAssembly) {
            var offer = recovery.beforeDraw(pilot, position, id);
            if (offer != null) return offer.rank(position);
        }
        if (window == Window.NONE) return Move.NONE;
        boolean main = window == Window.MAIN;
        if (!main) return searchMove(pilot, position, goal, false);
        if (ready) {
            var execution = goal instanceof ManaLoopAssembly manaGoal
                    ? manaLoops.executableMove(pilot, position, manaGoal.recipe()) : goal.executableMove(pilot, position);
            if (execution != Move.NONE) return execution;
        }
        var access = goal.accessMove(pilot, position);
        if (access != Move.NONE) return access;
        if (deploy(pilot, goal, position, false, false) != null) return Move.ADVANCE;
        if (goal instanceof ManaLoopAssembly) {
            var offer = recovery.next(pilot, position, id, reservedDraw == null);
            if (offer != null) return offer.rank(position);
        }
        var search = searchMove(pilot, position, goal, true);
        return search != Move.NONE ? search : deploy(pilot, goal, position, true, false) != null ? Move.ADVANCE : Move.NONE;
    }

    private Move searchMove(ComboPilot pilot, Position position, Coordinated goal, boolean main) {
        boolean canSearchNow = canTutor(position) && !searchBlocked(pilot.getPlayer());
        if (canSearchNow || main) {
            var choice = tutorChoice(pilot, position, goal);
            var search = canSearchNow ? legalTutor(pilot, position, goal, choice, main) : null;
            if (search != null) {
                if (search.finishes()) return Move.TUTOR_FINISH;
                return !search.draw() && choice.step() == Search.SEED ? Move.SEED : Move.ADVANCE;
            }
            if (main && choice.canDraw() && position.drawOffer(pilot, drawAccess) != null) return Move.ADVANCE;
        }
        return Move.NONE;
    }

    SpellAbility chooseBeforeDraw(ComboPilot pilot, Position position, Window window) {
        if (window == Window.UPKEEP && reservedDraw == null) {
            var recover = commitRecovery(pilot, recovery.beforeDraw(pilot, position, coordinator.activeId()));
            if (recover != null) return recover;
        }
        return chooseTutor(pilot, position, false);
    }

    SpellAbility chooseMainSetup(ComboPilot pilot, Position position) {
        if (goals.isEmpty()) return null;
        for (var goal : mana) {
            var cast = deploy(pilot, goal, position);
            if (cast != null) return cast;
        }
        var recover = commitRecovery(pilot, recovery.next(pilot, position, coordinator.activeId(), reservedDraw == null));
        if (recover != null) return recover;
        var tutor = chooseTutor(pilot, position, true);
        if (tutor != null) return tutor;
        var draw = chooseDrawAccess(pilot, position);
        if (draw != null) return draw;
        for (var goal : coordinated) {
            var cast = deploy(pilot, goal, position, true, true);
            if (cast == null) continue;
            if (goal instanceof ComboLine line) {
                pilot.reportRecipe(goal.setupId(), line.actionKind(cast), cast.getHostCard().getName());
            }
            return cast;
        }
        return null;
    }

    boolean stackRecoveryTrigger(ComboPilot pilot, WrappedAbility ability) {
        return recovery.stackTrigger(pilot, ability, coordinator.activeId());
    }

    boolean confirmsRecovery(ComboPilot pilot, WrappedAbility ability) {
        return recovery.confirms(pilot, ability, coordinator.activeId());
    }

    SpellAbility deploy(ComboPilot pilot, Coordinated goal, Position position) {
        return deploy(pilot, goal, position, false, true);
    }

    private SpellAbility deploy(ComboPilot pilot, Coordinated goal, Position position, boolean partial, boolean offer) {
        if ((offer && !coordinator.allows(goal)) || !goal.canDeployNow(pilot)) return null;
        var order = goal.deploymentOrder();
        String missing = null;
        for (String name : order) {
            if (position.board().containsKey(name) || position.deployable(goal, name) != null) continue;
            if (partial && inaccessible(position, goal, name)) return null;
            if (missing == null) missing = name;
            if (!partial) break;
        }
        if ((missing != null) != partial) {
            if (offer && missing != null) note(goal, Stage.DEPLOY, Status.MISSING_PIECE, missing);
            return null;
        }
        int turn = pilot.getPlayer().getGame().getPhaseHandler().getTurn();
        Object scope = goal.deploymentScope();
        var offered = turn == deploymentTurn ? deployments.get(scope) : null;
        String blocked = null;
        boolean compatible = false;
        for (String name : order) {
            if ((partial && !goal.deployBeforeComplete(name)) || position.board().containsKey(name)
                    || (offered != null && offered.contains(name))) continue;
            Card card = position.deployable(goal, name);
            if (card == null || card.isLand()) continue;
            if (!compatible) {
                if (!goal.canPursue(pilot, position)) {
                    if (offer) note(goal, Stage.DEPLOY, Status.BLOCKED, null);
                    return null;
                }
                compatible = true;
            }
            SpellAbility cast = goal.prepareDeployment(pilot, position, card);
            if (cast == null) {
                if (blocked == null) blocked = name;
                continue;
            }
            if (offer) recordDeployment(pilot, goal, cast, partial, turn, scope);
            return cast;
        }
        if (offer && blocked != null) note(goal, Stage.DEPLOY, Status.NO_LEGAL_ACTION, blocked);
        return null;
    }

    SpellAbility deployFundedPair(ComboPilot pilot, Coordinated goal, SpellAbility first, SpellAbility second) {
        if (!coordinator.allows(goal)) return null;
        var player = pilot.getPlayer();
        int turn = player.getGame().getPhaseHandler().getTurn();
        Object scope = goal.deploymentScope();
        var offered = turn == deploymentTurn ? deployments.get(scope) : null;
        if (offered != null && (offered.contains(first.getHostCard().getName()) || offered.contains(second.getHostCard().getName()))) {
            return null;
        }
        if (!fundsOrderedCasts(player, first, second)) return null;
        recordDeployment(pilot, goal, first, false, turn, scope);
        return first;
    }

    private void recordDeployment(ComboPilot pilot, Coordinated goal, SpellAbility cast, boolean partial, int turn, Object scope) {
        if (turn != deploymentTurn) {
            deployments.clear();
            deploymentTurn = turn;
        }
        var card = cast.getHostCard();
        deployments.computeIfAbsent(scope, unused -> new HashSet<>()).add(card.getName());
        goal.onDeploymentOffered(pilot, cast, partial);
        var status = card.isInZone(ZoneType.Graveyard) ? Status.GRAVEYARD_CAST_OFFERED
                : !partial ? Status.OFFERED
                : goal instanceof ManaLoopAssembly ? Status.ENGINE_OFFERED : Status.PARTIAL_OFFERED;
        note(goal, Stage.DEPLOY, status, card.getName());
    }

    private static boolean fundsOrderedCasts(Player player, SpellAbility first, SpellAbility second) {
        return !first.costHasManaX() && fundsOrderedCasts(player, first, second, List.of(), 0);
    }

    static boolean fundsOrderedCasts(Player player, SpellAbility first, SpellAbility second,
                                     List<Card> reserved, int nextDiscount) {
        if (!player.getManaPool().isEmpty() || second.costHasManaX()) return false;
        // Quote separately against Forge's spending restrictions. Don't reuse tapped sources or bank excess mana.
        var payment = quotedTapPayment(player, first, reserved, 0);
        if (payment == null) return false;
        var spent = new ArrayList<>(reserved);
        for (var mana : payment) spent.add(mana.getHostCard());
        return quotedTapPayment(player, second, spent, nextDiscount) != null;
    }

    static boolean fundsDeployment(Player player, SpellAbility cast, List<Card> reserved, int nextDiscount) {
        return quotedTapPayment(player, cast, reserved, nextDiscount) != null;
    }

    private static List<SpellAbility> quotedTapPayment(Player player, SpellAbility spell, List<Card> unavailable, int discount) {
        var cost = ComputerUtilMana.calculateManaCost(spell.getPayCosts(), spell, player, true, 0, false);
        cost.decreaseGenericMana(discount);
        var payment = ComputerUtilMana.getManaAbilitiesToPayCost(cost, spell, player, false, unavailable,
                null, List.of(), List.of(), 0);
        return payment != null && payment.stream().allMatch(mana -> mana.getPayCosts().getCostParts().size() == 1
                && mana.getPayCosts().getCostParts().get(0) instanceof CostTap) ? payment : null;
    }

    private static boolean inaccessible(Position position, Coordinated goal, String name) {
        var buried = position.graveyard().get(name);
        return buried != null ? !goal.canRecover(position, buried) : position.isFaceUpInExile(name);
    }

    private static TutorChoice tutorChoice(ComboPilot pilot, Position position, Goal goal) {
        if (!(goal instanceof Coordinated recipe)) return TutorChoice.direct(goal.tutorTarget(pilot, position));
        if (!recipe.canSearch(pilot, position)) return TutorChoice.NONE;
        boolean anchored = false;
        int missing = 0;
        List<String> libraryPieces = null;
        List<String> partners = null;
        for (String name : recipe.tutorOrder()) {
            boolean finishOnly = recipe.tutorLast(name);
            if (position.board().containsKey(name) || position.deployable(recipe, name) != null) {
                anchored |= !finishOnly;
                continue;
            }
            missing++;
            var buried = position.graveyard().get(name);
            if (buried != null) {
                // A recoverable card isn't a library target.
                if (!recipe.canRecover(position, buried)) return TutorChoice.NONE;
                continue;
            }
            if (position.isFaceUpInExile(name)) return TutorChoice.NONE;
            if (libraryPieces == null) libraryPieces = new ArrayList<>();
            libraryPieces.add(name);
            if (!finishOnly) {
                if (partners == null) partners = new ArrayList<>();
                partners.add(name);
            }
        }
        if (libraryPieces == null) return TutorChoice.NONE;
        if (missing == 1) return new TutorChoice(libraryPieces, Search.FINISH, libraryPieces);
        if (anchored) return new TutorChoice(partners == null ? List.of() : partners, Search.ADVANCE, libraryPieces);
        if (partners == null || !recipe.canSeed()) return TutorChoice.NONE;
        partners.removeIf(name -> !recipe.deployBeforeComplete(name));
        return partners.isEmpty() ? TutorChoice.NONE : new TutorChoice(partners, Search.SEED, libraryPieces);
    }

    static boolean searchBlocked(Player player) {
        return player.hasKeyword("CantSearchLibrary")
                || player.hasKeyword("Spells and abilities you control can't cause you to search your library.");
    }

    private boolean canTutor(Position position) {
        int turn = position.player().getGame().getPhaseHandler().getTurn();
        return reservedDraw == null && position.hasTutor()
                && (tutorTurn != turn || (coordinator.enabled() && topSearchTurn != turn));
    }

    private SpellAbility chooseDrawAccess(ComboPilot pilot, Position position) {
        var goal = coordinator.activeGoal();
        if (goal == null) return null;
        var choice = tutorChoice(pilot, position, goal);
        if (!choice.canDraw()) return null;
        var action = position.drawOffer(pilot, drawAccess);
        return action == null ? null : drawAccess.offer(pilot, goal.setupId(), choice.libraryPieces(), action);
    }

    record RevealedPick(Coordinated goal, Card card) {
        void report(ComboPilot pilot, SpellAbility look) {
            if (goal == null) return; // A prior tutor already attributed this reservation.
            var kind = look != null && goal instanceof TopRecastLine recast && recast.isLookSource(look.getHostCard())
                    ? ComboPilot.Kind.RECAST_TOP_ORDER : ComboPilot.Kind.PLAN_DRAW_ORDER;
            pilot.reportRecipe(goal.setupId(), kind, card.getName());
        }
    }

    RevealedPick pickRevealed(ComboPilot pilot, CardCollectionView revealed) {
        var player = pilot.getPlayer();
        if (!coordinator.enabled() || revealed.isEmpty() || !player.canDraw()) return null;
        if (reservedDraw != null) {
            for (var card : revealed) {
                if (card.getOwner() == player && card.getId() == reservedDraw.cardId()) return new RevealedPick(null, card);
            }
            return null;
        }
        var position = new Position(player);
        var active = coordinator.activeGoal();
        var continuing = active != null && continuing(pilot, active);
        Coordinated winner = null;
        Search stage = null;
        Card best = null;
        for (var goal : coordinated) {
            if (continuing && goal != active) continue;
            var choice = tutorChoice(pilot, position, goal);
            if (stage != null && (choice.step().compareTo(stage) < 0 || (choice.step() == stage && goal != active))) continue;
            // Prefer a card that can start the engine over an unanchored payoff.
            var card = revealedPiece(player, revealed, choice.targets());
            if (card == null && choice.canDraw()) card = revealedPiece(player, revealed, choice.libraryPieces());
            if (card == null) continue;
            best = card;
            stage = choice.step();
            winner = goal;
        }
        return best == null ? null : new RevealedPick(winner, best);
    }

    private static Card revealedPiece(Player player, CardCollectionView revealed, List<String> pieces) {
        for (String piece : pieces) {
            var card = nativeTarget(player, revealed, piece);
            if (card != null) return card;
        }
        return null;
    }

    private boolean maySearchForDrawSource(Position position, TutorChoice choice) {
        return choice.canDraw() && !choice.libraryPieces().contains(ComboDrawAccess.SOURCE)
                && drawAccess.canFindSource(position);
    }

    private record SearchPayment(ManaCost mana, Card reserved) {}

    SpellAbility chooseRecastDevelopment(ComboPilot pilot, Position position) {
        TopRecastLine selected = null;
        RecastAccess.Offer offer = null;
        int bestRank = 0;
        for (var goal : coordinated) {
            if (!(goal instanceof TopRecastLine line) || line.continuing()) continue;
            String name = line.developmentTarget(position, true);
            if (name == null || line.developmentRank(name) <= bestRank) continue;
            var candidate = line.prepareDevelopment(pilot, position, name);
            if (candidate == null) continue;
            selected = line;
            offer = candidate;
            bestRank = line.developmentRank(name);
        }
        return selected == null ? null : selected.commitDevelopment(pilot, position, offer);
    }

    SpellAbility chooseStockFirstTutor(ComboPilot pilot, Window window, List<SpellAbility> stock) {
        boolean main = window == Window.MAIN;
        boolean exactSearch = !mana.isEmpty() || stockFirstRecastSearch;
        if ((!exactSearch && (main || !stockFirstPersistSearch)) || (stock != null && stock.size() > 1)) return null;
        var player = pilot.getPlayer();
        int turn = player.getGame().getPhaseHandler().getTurn();
        if ((exactSearch && tutorTurn == turn) || (stockFirstSearch != null && turn <= stockFirstSearch.finalTurn())) return null;
        var position = new Position(player);
        if (!canTutor(position) || searchBlocked(player) || !canQuotePayments(player)) return null;
        var stockAction = stock == null || stock.isEmpty() ? null : stock.get(0);
        for (var goal : goals) {
            if ((goal instanceof PersistMillLine && main) || (goal instanceof OracleConsultationPilot && mana.isEmpty())) continue;
            String target = stockFirstMissing(pilot, position, goal);
            if (target == null) continue;
            var profile = goal instanceof OracleConsultationPilot ? TutorProfile.ORACLE_FINISH : goal.tutorProfile();
            for (Tutor tutor : profile.tutors) {
                // Top-deck tutors need the imminent normal draw. Hand tutors finish in a main phase.
                if ((tutor.destination == ZoneType.Hand) != main || !tutor.accepts(target) || !tutor.canStart(player)) continue;
                var source = tutor.source(position);
                if (source == null || (tutorTurn == turn && offeredTutors.contains(source.getId()))) continue;
                if (stockAction != null && (stockAction.getHostCard() != source || !tutor.matches(stockAction))) {
                    if (goal instanceof TopRecastLine recast) pilot.reportRecastRejection(recast.plan(),
                            PilotProgress.RecastRejectionKind.STOCK_ACTION_PREFERRED, stockAction.getHostCard().getName());
                    continue;
                }
                var action = tutor.prepare(pilot, source);
                if (action == null || !action.getPayCosts().isOnlyManaCost()) continue;
                var cost = action.getPayCosts().getTotalMana();
                var payment = stockFirstPayment(pilot, position, goal, target, null);
                if (payment == null) break;
                if (goal instanceof OracleConsultationPilot) {
                    var spent = ComputerUtilMana.getManaSourcesToPayCost(new ManaCostBeingPaid(cost), action, player, false);
                    if (spent == null || !OracleConsultationPilot.hasBasicManaReserve(player, spent)) continue;
                }
                if (!fundsSearchPath(player, action, cost, payment)) {
                    if (goal instanceof TopRecastLine recast) pilot.reportRecastRejection(recast.plan(),
                            PilotProgress.RecastRejectionKind.UNPAYABLE_ACCESS, source.getName());
                    continue;
                }
                return offerTutor(pilot, new TutorOffer(action, tutor, goal, TutorChoice.direct(target), target, false), turn);
            }
        }
        return null;
    }

    private static String stockFirstMissing(ComboPilot pilot, Position position, Goal goal) {
        if (goal instanceof PersistMillLine line) return line.stockFirstSearchTarget(pilot, position, null);
        String missing;
        if (goal instanceof ManaLoopAssembly line) missing = line.stockFirstMissing(pilot, position, false);
        else if (goal instanceof OracleConsultationPilot line) missing = line.stockFirstMissing(pilot, position);
        else if (goal instanceof TopRecastLine line) missing = line.stockFirstMissing(pilot, position, false);
        else return null;
        return missing == null || position.graveyard().containsKey(missing) || position.isFaceUpInExile(missing) ? null : missing;
    }

    private static SearchPayment stockFirstPayment(ComboPilot pilot, Position position, Goal goal, String target, Card revealed) {
        if (goal instanceof PersistMillLine line) {
            if (line.stockFirstSearchTarget(pilot, position, revealed) == null) return null;
            var face = StaticData.instance().getCommonCards().getFaceByName(target);
            return face != null && face.getType().isArtifact() && face.getManaCost().isPureGeneric()
                    && face.getManaCost().countX() == 0 ? new SearchPayment(face.getManaCost(), null) : null;
        }
        if (goal instanceof OracleConsultationPilot) return new SearchPayment(OracleConsultationPilot.comboMana(), null);
        var player = position.player();
        if (revealed == null) {
            revealed = previewCard(player, target);
            if (revealed == null) return null;
        }
        if (goal instanceof TopRecastLine line) {
            var cost = line.searchFinishCost(pilot, position, revealed);
            return cost == null ? null : new SearchPayment(cost, position.board().get(line.sourceName()));
        }
        var line = (ManaLoopAssembly) goal;
        var cost = ManaLoopPilot.searchFinishCost(line.recipe(), position, revealed);
        return cost == null ? null : new SearchPayment(cost, position.board().get(line.recipe().producer()));
    }

    SpellAbility deployStockFirstSearch(ComboPilot pilot, Position position) {
        var queued = stockFirstSearch;
        if (queued == null) return null;
        int turn = position.player().getGame().getPhaseHandler().getTurn();
        if (turn > queued.finalTurn()) {
            stockFirstSearch = null;
            return null;
        }
        // Recast finishes revalidate any held piece in the line itself. The search
        // still owns this window so another tutor can't displace the imminent draw.
        if (!(queued.goal() instanceof ManaLoopAssembly line)) return null;
        String missing = line.stockFirstMissing(pilot, position, true);
        var card = missing == null ? null : position.hand().get(missing);
        if (card == null || card.getId() != queued.cardId() || !canQuotePayments(position.player())) return null;
        var payment = stockFirstPayment(pilot, position, line, missing, card);
        var cast = payment == null ? null : line.prepareDeployment(pilot, position, card);
        if (cast == null || !fundsSearchPath(position.player(), cast, ManaCost.ZERO, payment)) return null;
        stockFirstSearch = null;
        line.onDeploymentOffered(pilot, cast, false);
        note(line, Stage.DEPLOY, Status.OFFERED, missing);
        return cast;
    }

    static Card castRestriction(Player player) {
        for (var card : player.getGame().getCardsIn(List.of(ZoneType.Battlefield, ZoneType.Command))) {
            if (card.isPhasedOut()) continue;
            for (var ability : card.getStaticAbilities()) {
                // A quote made before a spell enters the stack can miss a casting tax.
                if (ability.checkConditions(StaticAbilityMode.RaiseCost)
                        || ability.checkConditions(StaticAbilityMode.CantBeCast)) return card;
            }
        }
        return null;
    }

    private static boolean canQuotePayments(Player player) {
        // Don't bank mana that can empty before the draw, or assume a land drop or a future untap.
        if (!player.getManaPool().isEmpty()) return false;
        for (var card : player.getGame().getCardsIn(List.of(ZoneType.Battlefield, ZoneType.Command))) {
            if (!card.isPhasedOut() && card.getStaticAbilities().stream().anyMatch(sa ->
                    sa.checkConditions(StaticAbilityMode.RaiseCost) || sa.checkConditions(StaticAbilityMode.CantBeCast)
                            || sa.checkConditions(StaticAbilityMode.CantBeActivated))) {
                return false;
            }
        }
        return true;
    }

    static Card previewCard(Player player, String name) {
        var paper = StaticData.instance().getCommonCards().getUniqueByName(name);
        // A detached catalog preview. Negative IDs skip printed abilities in CardFactory.
        return paper == null ? null : CardFactory.getCard(paper, player, Integer.MAX_VALUE, player.getGame());
    }

    static boolean fundsWithout(Player player, SpellAbility action, Card reserved) {
        if (reserved == null) return ComputerUtilMana.canPayManaCost(action, player, 0, false);
        var total = ComputerUtilMana.calculateManaCost(action.getPayCosts(), action, player, true, 0, false);
        return ComputerUtilMana.getManaAbilitiesToPayCost(total, action, player, false, List.of(reserved),
                null, List.of(), List.of(), 0) != null;
    }

    private static boolean fundsSearchPath(Player player, SpellAbility context, ManaCost initial, SearchPayment payment) {
        var total = new ManaCostBeingPaid(ManaCost.combine(initial, payment.mana()));
        if (payment.reserved() == null) return ComputerUtilMana.canPayManaCost(total, context, player, false);
        return ComputerUtilMana.getManaAbilitiesToPayCost(total, context, player, false, List.of(payment.reserved()),
                null, List.of(), List.of(), 0) != null;
    }

    private SpellAbility chooseTutor(ComboPilot pilot, Position position, boolean main) {
        Player player = pilot.getPlayer();
        int turn = player.getGame().getPhaseHandler().getTurn();
        if (!canTutor(position)) return null;
        boolean searchBlocked = searchBlocked(player);
        TutorOffer setupOffer = null;
        for (var goal : goals) {
            if (!coordinator.allows(goal) || (!main && !(goal instanceof Coordinated))) continue;
            var tutors = goal.tutorProfile().tutors;
            if (tutors.stream().noneMatch(tutor -> (main || tutor.instantSpeed()) && tutor.source(position) != null)) continue;
            if (searchBlocked) {
                note(goal, Stage.TUTOR, Status.BLOCKED, null);
                continue;
            }
            var choice = tutorChoice(pilot, position, goal);
            var offer = legalTutor(pilot, position, goal, choice, main);
            if (offer == null) {
                if (choice.targets().isEmpty()) note(goal, Stage.TUTOR, Status.NO_TARGET, null);
                else note(goal, Stage.TUTOR, Status.NO_LEGAL_ACTION, choice.targets().get(0));
            } else if (offer.finishes()) return offerTutor(pilot, offer, turn);
            else if (setupOffer == null || offer.betterSetupThan(setupOffer)) setupOffer = offer;
        }
        return setupOffer == null ? null : offerTutor(pilot, setupOffer, turn);
    }

    SpellAbility fundedRecastTutor(ComboPilot pilot, Position position, TopRecastLine goal, String payoff) {
        var player = position.player();
        if (!coordinator.allows(goal) || !canTutor(position) || searchBlocked(player) || !canQuotePayments(player)) return null;
        var preview = previewCard(player, payoff);
        if (preview == null || !goal.canFinishWith(pilot, position, preview, 1)) return null;
        var followUp = RecastAccess.fixedPermanentCast(preview, player);
        if (followUp == null) return null;
        var offer = legalTutor(pilot, position, goal, TutorChoice.direct(payoff), true, followUp,
                position.board().get(goal.sourceName()));
        return offer == null ? null : offerTutor(pilot, offer, player.getGame().getPhaseHandler().getTurn(), false);
    }

    private TutorOffer legalTutor(ComboPilot pilot, Position position, Goal goal, TutorChoice choice, boolean main) {
        return legalTutor(pilot, position, goal, choice, main, null, null);
    }

    private TutorOffer legalTutor(ComboPilot pilot, Position position, Goal goal, TutorChoice choice, boolean main,
                                  SpellAbility followUp, Card reserved) {
        var player = pilot.getPlayer();
        int turn = player.getGame().getPhaseHandler().getTurn();
        // A draw engine can be a better use of a limited tutor even before the last piece.
        // Keep exact searches when the currently payable tutors cover all unknowns.
        var uncovered = maySearchForDrawSource(position, choice) ? new HashSet<>(choice.libraryPieces()) : null;
        TutorOffer direct = null;
        TutorOffer draw = null;
        for (Tutor tutor : goal.tutorProfile().tutors) {
            if (!main && !tutor.instantSpeed()) continue;
            var card = tutor.source(position);
            if (card == null || (tutorTurn == turn && offeredTutors.contains(card.getId())) || !tutor.canStart(player)) continue;
            String target = null;
            if (direct == null) {
                for (String piece : choice.targets()) {
                    if (!tutor.accepts(piece)) continue;
                    target = piece;
                    break;
                }
            }
            boolean checkCoverage = uncovered != null && !uncovered.isEmpty();
            boolean findDrawSource = checkCoverage && draw == null && tutor.accepts(ComboDrawAccess.SOURCE);
            if (target == null && !findDrawSource && !(checkCoverage && uncovered.stream().anyMatch(tutor::accepts))) continue;
            var action = tutor.prepare(pilot, card);
            if (action == null) continue;
            if (followUp != null) {
                // Inventors' Fair is spent by the search, not available to pay for either step.
                var unavailable = action.isSpell() ? List.of(reserved) : List.of(reserved, card);
                if (!fundsOrderedCasts(player, action, followUp, unavailable, 0)) continue;
            }
            if (target != null) {
                direct = new TutorOffer(action, tutor, goal, choice, target, false);
                if (choice.step() == Search.FINISH) return direct;
            }
            if (checkCoverage) uncovered.removeIf(tutor::accepts);
            if (findDrawSource) draw = new TutorOffer(action, tutor, goal, choice, ComboDrawAccess.SOURCE, true);
            if (direct != null && (!checkCoverage || uncovered.isEmpty())) return direct;
        }
        return draw != null && !uncovered.isEmpty() ? draw : direct;
    }

    private SpellAbility offerTutor(ComboPilot pilot, TutorOffer offer, int turn) {
        return offerTutor(pilot, offer, turn, true);
    }

    private SpellAbility offerTutor(ComboPilot pilot, TutorOffer offer, int turn, boolean reportOffer) {
        if (!pilot.stockFirst()) coordinator.commit(offer.goal());
        if (tutorTurn != turn) {
            offeredTutors.clear();
            tutorTurn = turn;
        }
        offeredTutors.add(offer.spell().getHostCard().getId());
        pendingTutor = offer;
        if (offer.draw()) {
            pilot.reportRecipe(offer.goal().setupId(), ComboPilot.Kind.PLAN_DRAW_TUTOR_OFFER, offer.tutor().name);
            note(offer.goal(), Stage.TUTOR, Status.DRAW_SOURCE_OFFERED, offer.preferred());
            return offer.spell();
        }
        var kind = offer.goal() instanceof ManaLoopAssembly ? switch (offer.choice().step()) {
            case SEED -> ComboPilot.Kind.LOOP_ENGINE_SEED_TUTOR;
            case ADVANCE -> ComboPilot.Kind.LOOP_ENGINE_TUTOR;
            case FINISH -> ComboPilot.Kind.OFFER_TUTOR;
        } : ComboPilot.Kind.OFFER_TUTOR;
        if (reportOffer) pilot.reportRecipe(offer.goal().setupId(), kind, offer.tutor().name);
        note(offer.goal(), Stage.TUTOR, tutorStatus(offer.goal(), offer.choice().step(), false), offer.preferred());
        return offer.spell();
    }

    private static Status tutorStatus(Goal goal, Search step, boolean selected) {
        boolean mana = goal instanceof ManaLoopAssembly;
        return switch (step) {
            case SEED -> mana ? (selected ? Status.ENGINE_SEED_TARGET_SELECTED : Status.ENGINE_SEED_OFFERED)
                    : (selected ? Status.SEED_TARGET_SELECTED : Status.SEED_OFFERED);
            case ADVANCE -> mana ? (selected ? Status.ENGINE_TARGET_SELECTED : Status.ENGINE_OFFERED)
                    : (selected ? Status.PARTIAL_TARGET_SELECTED : Status.PARTIAL_OFFERED);
            case FINISH -> selected ? Status.TARGET_SELECTED : Status.OFFERED;
        };
    }

    Card selectTutorTarget(ComboPilot pilot, ZoneType destination, List<ZoneType> origin,
                           SpellAbility ability, CardCollection choices, DelayedReveal reveal, Player decider) {
        Player player = pilot.getPlayer();
        if (ability == null || decider != player || player.getController() != pilot || ability.getActivatingPlayer() != player
                || !origin.equals(List.of(ZoneType.Library))) return null;
        var resolving = player.getGame().getStack().getResolvingAbility();
        if (resolving == ability && destination == ZoneType.Battlefield) {
            for (var goal : coordinated) {
                if (!(goal instanceof TopRecastLine recast) || !recast.ownsAccessSearch(ability)) continue;
                var piece = recast.selectAccessTarget(pilot, choices);
                return piece == null ? null : selectTarget(pilot, goal, TutorChoice.direct(piece.getName()), piece, reveal,
                        ComboPilot.Kind.PLAN_NATIVE_SEARCH_TARGET);
            }
        }
        var pending = pendingTutor;
        if (pending == null || resolving != ability || !ManaLoopEvidence.matches(ability, pending.spell().getId())
                || destination != pending.tutor().destination || !pending.tutor().matches(ability)) {
            if (pilot.stockFirst()) {
                if (resolving != ability) return null;
                if (pilot.developsRecast()) return selectStockFirstRecast(pilot, ability, choices, reveal);
                return destination == ZoneType.Hand ? selectStockFirstNativeOutlet(pilot, ability, choices, reveal) : null;
            }
            if (resolving == null || resolving.getActivatingPlayer() != player) return null;
            var search = resolving instanceof WrappedAbility trigger ? trigger.getWrappedAbility() : resolving;
            return (ability == resolving || ability == search) && destination != null
                    && destination.name().equals(search.getParam("Destination")) && singleCardSearch(search)
                    ? selectNativeTarget(pilot, destination, resolving, search, choices, reveal) : null;
        }
        pendingTutor = null;
        var position = new Position(player);
        if (pilot.stockFirst()) {
            var goal = pending.goal();
            var card = nativeTarget(player, choices, pending.preferred());
            if (card != null && card.getName().equals(stockFirstMissing(pilot, position, goal))) {
                var payment = stockFirstPayment(pilot, position, goal, card.getName(), card);
                // Giada already checked both payments before offering; keep its established selection policy.
                if (payment != null && (goal instanceof PersistMillLine || (canQuotePayments(player)
                        && fundsSearchPath(player, ability, ManaCost.ZERO, payment)))) {
                    if (goal instanceof ManaLoopAssembly line && line.recipe().usesEnginePiece(card.getName())) {
                        commitStockFirstSearch(player, line, card);
                    } else if (goal instanceof TopRecastLine recast && destination == ZoneType.Library) {
                        commitStockFirstSearch(player, recast, card);
                    }
                    return selectTarget(pilot, goal, pending.choice(), card, reveal, ComboPilot.Kind.SELECT_TUTOR_TARGET);
                }
            }
            note(pending.goal(), Stage.TUTOR, Status.TARGET_UNAVAILABLE, pending.preferred());
            return null;
        }
        var stillUseful = tutorChoice(pilot, position, pending.goal());
        if (pending.draw() && maySearchForDrawSource(position, stillUseful)
                && stillUseful.libraryPieces().stream().anyMatch(piece -> !pending.tutor().accepts(piece))) {
            var card = nativeTarget(player, choices, pending.preferred());
            if (card != null) {
                if (destination == ZoneType.Library) reserveTopDraw(player, ability, card);
                if (reveal != null) pilot.reveal(reveal);
                pilot.reportRecipe(pending.goal().setupId(), ComboPilot.Kind.PLAN_DRAW_TUTOR_TARGET, card.getName());
                note(pending.goal(), Stage.TUTOR, Status.DRAW_SOURCE_SELECTED, card.getName());
                return card;
            }
        }
        // A response may leave an exact target or make the draw source unavailable.
        var direct = pending.draw() ? stillUseful : pending.choice();
        for (String piece : direct.targets()) {
            if (!stillUseful.targets().contains(piece)) continue;
            var card = nativeTarget(player, choices, piece);
            if (card == null) continue;
            if (destination == ZoneType.Library) reserveTopDraw(player, ability, card);
            return selectTarget(pilot, pending.goal(), direct, card, reveal, ComboPilot.Kind.SELECT_TUTOR_TARGET);
        }
        note(pending.goal(), Stage.TUTOR, Status.TARGET_UNAVAILABLE, pending.preferred());
        return null;
    }

    private void commitStockFirstSearch(Player player, Coordinated goal, Card card) {
        var phases = player.getGame().getPhaseHandler();
        int finalTurn = phases.getTurn() + (phases.getPlayerTurn() == player ? 0 : 1);
        stockFirstSearch = new StockFirstSearch(goal, card.getId(), finalTurn);
    }

    private SpellAbility commitRecovery(ComboPilot pilot, ManaLoopRecovery.Offer offer) {
        var action = recovery.commit(pilot, offer);
        if (action != null && offer.putsOnTop()) {
            Player player = pilot.getPlayer();
            watchReservation(player);
            pendingRecovery = new DrawReservation(player, offer.card().getId(), action.getId());
        }
        return action;
    }

    private void watchReservation(Player player) {
        if (!watchingReservation) {
            player.getGame().subscribeToEvents(this);
            watchingReservation = true;
        }
    }

    private void reserveTopDraw(Player player, SpellAbility search, Card card) {
        if (!coordinator.enabled()) return;
        watchReservation(player);
        topSearchTurn = player.getGame().getPhaseHandler().getTurn();
        reservedDraw = new DrawReservation(player, card.getId(), search.getId());
    }

    @Subscribe public void onReservedCardMoved(GameEventCardChangeZone event) {
        var reserved = reservedDraw;
        if (reserved != null && event.card().getId() == reserved.cardId() && event.from() != null
                && event.from().zoneType() == ZoneType.Library && !entersLibrary(event, reserved.player())) {
            reservedDraw = null;
        }
        var recovery = pendingRecovery;
        if (recovery == null || event.card().getId() != recovery.cardId() || event.from() == null
                || event.from().zoneType() != ZoneType.Graveyard || !entersLibrary(event, recovery.player())) return;
        var resolving = recovery.player().getGame().getStack().getResolvingAbility();
        if (resolving != null && ManaLoopEvidence.matches(resolving, recovery.searchId())) {
            reservedDraw = recovery;
            pendingRecovery = null;
        }
    }

    private static boolean entersLibrary(GameEventCardChangeZone event, Player player) {
        var destination = event.to();
        return destination != null && destination.zoneType() == ZoneType.Library
                && destination.player() != null && destination.player().getId() == player.getId();
    }

    @Subscribe public void onLibraryShuffle(GameEventShuffle event) {
        var reserved = reservedDraw;
        if (reserved == null || event.player().getId() != reserved.player().getId()) return;
        var resolving = reserved.player().getGame().getStack().getResolvingAbility();
        // The tutor shuffles before putting its own selected card on top.
        if (resolving == null || !ManaLoopEvidence.matches(resolving, reserved.searchId())) reservedDraw = null;
    }

    boolean declinesSearchTrigger(ComboPilot pilot, WrappedAbility ability) {
        if (reservedDraw == null || ability.getDecider() != pilot.getPlayer()) return false;
        var search = ability.getWrappedAbility();
        return search.getApi() == ApiType.ChangeZone && "Library".equals(search.getParam("Origin"))
                && "True".equals(search.getParam("ShuffleNonMandatory"));
    }

    List<SpellAbility> preserveTutoredDraw(List<SpellAbility> stock) {
        if (reservedDraw == null || stock == null) return stock;
        List<SpellAbility> safe = null;
        for (int i = 0; i < stock.size(); i++) {
            var action = stock.get(i);
            if (singleCardSearch(action)) {
                if (stock.size() == 1) return null;
                if (safe == null) safe = new ArrayList<>(stock.subList(0, i));
            } else if (safe != null) safe.add(action);
        }
        // Forge retries an empty action list; null passes priority.
        return safe == null ? stock : safe.isEmpty() ? null : safe;
    }

    private static boolean singleCardSearch(SpellAbility action) {
        if (action.getApi() != ApiType.ChangeZone || !"Library".equals(action.getParam("Origin"))
                || !action.hasParam("ChangeType") || action.hasParam("Defined") || action.usesTargeting()
                || !"1".equals(action.getParamOrDefault("ChangeNum", "1"))) return false;
        return switch (action.getParamOrDefault("Destination", "")) {
            case "Hand", "Battlefield" -> true;
            case "Library" -> "0".equals(action.getParam("LibraryPosition"));
            default -> false;
        };
    }

    private static Card nativeTarget(Player player, CardCollectionView choices, String piece) {
        for (Card card : choices) if (card.getOwner() == player && card.getName().equals(piece)) return card;
        return null;
    }

    private Card selectStockFirstRecast(ComboPilot pilot, SpellAbility search, CardCollection choices, DelayedReveal reveal) {
        // Change only a reviewed search's already-funded choice; Forge supplies the
        // legal candidates (including the paid X). Don't quote the combo through taxes here.
        if (search.isCopied() || !(RecastAccess.isWhirSearch(search)
                || (singleCardSearch(search) && TutorProfile.RECAST.tutors.stream().anyMatch(tutor -> tutor.matches(search))))) return null;
        var player = pilot.getPlayer();
        var position = new Position(player);
        TopRecastLine selected = null;
        Card card = null;
        int bestRank = 0;
        for (var goal : coordinated) {
            if (!(goal instanceof TopRecastLine line)) continue;
            var name = line.developmentTarget(position, false);
            if (name == null || line.developmentRank(name) <= bestRank) continue;
            var candidate = nativeTarget(player, choices, name);
            if (candidate == null) continue;
            card = candidate;
            selected = line;
            bestRank = line.developmentRank(name);
        }
        return card == null ? null : selectTarget(pilot, selected,
                new TutorChoice(List.of(card.getName()), Search.ADVANCE, List.of()), card, reveal,
                ComboPilot.Kind.PLAN_NATIVE_SEARCH_TARGET);
    }

    private Card selectStockFirstNativeOutlet(ComboPilot pilot, SpellAbility search, CardCollection choices, DelayedReveal reveal) {
        // Stock already elected to spend the land and paid the search cost. Change the
        // choice, not when to search or whether to spend mana on further setup.
        if (!pilot.isOwnMain() || !search.isActivatedAbility() || search.isCopied() || !Tutor.FAIR.matches(search)) return null;
        var position = new Position(pilot.getPlayer());
        for (var goal : goals) {
            if (!(goal instanceof PersistMillLine line)) continue;
            var name = line.damageOutlet();
            if (name == null) continue;
            var card = nativeTarget(pilot.getPlayer(), choices, name);
            if (card != null && line.canTakeNativeOutlet(pilot, position, card)) {
                return selectTarget(pilot, line, TutorChoice.direct(name), card, reveal, ComboPilot.Kind.PLAN_NATIVE_SEARCH_TARGET);
            }
        }
        return null;
    }

    private Card selectNativeTarget(ComboPilot pilot, ZoneType destination, SpellAbility resolving, SpellAbility search,
                                    CardCollection choices, DelayedReveal reveal) {
        if (!coordinator.enabled()) return null;
        var player = pilot.getPlayer();
        if (destination == ZoneType.Library && (reservedDraw != null || !player.canDraw())) return null;
        var position = new Position(player);
        var afterSearch = search.getSubAbility();
        if (afterSearch != null && afterSearch.getApi() == ApiType.Discard && "Random".equals(afterSearch.getParam("Mode"))
                && position.hand().isEmpty()) return null;
        Coordinated best = null;
        TutorChoice bestChoice = TutorChoice.NONE;
        Card selected = null;
        var drawGoal = coordinator.activeGoal();
        TutorChoice drawChoice = TutorChoice.NONE;
        for (var goal : coordinated) {
            if (!coordinator.allows(goal)) continue;
            var choice = tutorChoice(pilot, position, goal);
            if (goal == drawGoal) drawChoice = choice;
            if (best != null && choice.step().compareTo(bestChoice.step()) <= 0) continue;
            for (String piece : choice.targets()) {
                var card = nativeTarget(player, choices, piece);
                if (card == null || (destination == ZoneType.Battlefield
                        && (card.isAura() || card.getManaCost().countX() > 0))) continue;
                best = goal;
                bestChoice = choice;
                selected = card;
                break;
            }
        }
        if (best != null) {
            if (destination == ZoneType.Library) reserveTopDraw(player, resolving, selected);
            return selectTarget(pilot, best, bestChoice, selected, reveal, ComboPilot.Kind.PLAN_NATIVE_SEARCH_TARGET);
        }
        if (drawGoal == null || !drawChoice.canDraw() || !drawAccess.canFindSource(position)) return null;
        var ring = nativeTarget(player, choices, ComboDrawAccess.SOURCE);
        if (ring == null) return null;
        if (destination == ZoneType.Library) reserveTopDraw(player, resolving, ring);
        if (reveal != null) pilot.reveal(reveal);
        pilot.reportRecipe(drawGoal.setupId(), ComboPilot.Kind.PLAN_DRAW_TUTOR_TARGET, ring.getName());
        note(drawGoal, Stage.TUTOR, Status.DRAW_SOURCE_SELECTED, ring.getName());
        return ring;
    }

    private Card selectTarget(ComboPilot pilot, Goal goal, TutorChoice choice, Card card, DelayedReveal reveal,
                              ComboPilot.Kind kind) {
        if (reveal != null) pilot.reveal(reveal);
        if (!pilot.stockFirst()) coordinator.commit(goal);
        pilot.reportRecipe(goal.setupId(), kind, card.getName());
        note(goal, Stage.TUTOR, tutorStatus(goal, choice.step(), true), card.getName());
        return card;
    }

    private void note(Goal goal, Stage stage, Status status, String card) {
        if (progress != null) progress.onSetup(goal.setupId(), stage, status, card);
    }
}
