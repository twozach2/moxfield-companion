package companion.forgepilot;

import forge.card.mana.ManaCost;
import forge.game.GameActionUtil;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.cost.CostAdjustment;
import forge.game.cost.CostTap;
import forge.game.card.CardCollection;
import forge.game.card.CardCollectionView;
import forge.game.keyword.Keyword;
import forge.game.mana.ManaCostBeingPaid;
import forge.game.phase.PhaseType;
import forge.game.player.Player;
import forge.game.spellability.Spell;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbility;
import forge.game.staticability.StaticAbilityMode;
import forge.game.zone.ZoneType;

import java.util.List;
import java.util.Map;
import java.util.Set;

import static companion.forgepilot.PilotProgress.RecastRejectionKind.*;

/** Bounded draw from a tap/draw/return-to-top permanent with a checked top cast and optional life payoff. */
final class TopRecastLine implements ComboLine, ComboSetup.Coordinated {
    private static final int MAX_DRAWS = 3;
    private static final Set<String> PRINTED_ARTIFACT_DISCOUNT = Set.of("Mode", "ValidCard", "Type", "Activator", "Amount", "Description");
    private static final Set<String> QUOTABLE_TOP_TYPES = Set.of("Card.TopLibrary+YouCtrl",
            "Artifact.TopLibrary+YouCtrl+nonLand", "Artifact.TopLibrary+YouCtrl");
    private static final Set<String> DRAW_PARAMS = Set.of("AB", "Cost", "Defined", "NumCards",
            "SubAbility", "AILogic", "SpellDescription");
    private static final Set<String> RETURN_PARAMS = Set.of("DB", "Defined", "Origin", "Destination", "LibraryPosition");
    record Recipe(ComboPlan plan, boolean lifePaid) {
        String source() { return plan.pieces().get(0).name(); }
        String permission() { return plan.pieces().get(1).name(); }
        String discount() { return plan.pieces().get(2).name(); }
        String payoff() {
            return lifePaid ? discount() : plan.pieces().size() == 4 ? plan.pieces().get(3).name() : null;
        }
        boolean supportsStockFirstTutor() { return !lifePaid && payoff() != null; }
    }

    private final Recipe recipe;
    private final RecastAccess access;
    private int attemptedTurn = -1;
    private int payoffDrawTurn = -1;
    private PhaseType phase;
    private int cardId = -1;
    private int waiting = -1;
    private int libraryBefore;
    private int cardsDrawnBefore;
    private int draws;
    private boolean recasting;
    private int lifeBeforeCast;
    private int castCountBefore;
    private int shotTurn = -1;
    private int shots;
    private LifeRecastPayoff.Shot pendingShot;
    private final List<String> deploymentOrder;
    private int attachTurn = -1;

    TopRecastLine(Recipe recipe) {
        this.recipe = recipe;
        access = recipe.supportsStockFirstTutor() ? new RecastAccess() : null;
        deploymentOrder = recipe.plan().pieces().stream().map(ComboPlan.Piece::name).toList();
    }

    @Override public List<String> deploymentOrder() { return deploymentOrder; }

    @Override public ComboSetup.TutorProfile tutorProfile() {
        return recipe.lifePaid() ? ComboSetup.TutorProfile.LIFE_RECAST : ComboSetup.TutorProfile.RECAST;
    }

    @Override
    public ComboPlan plan() {
        return recipe.plan();
    }

    boolean lifePaid() {
        return recipe.lifePaid();
    }

    @Override public boolean continuing() {
        return cardId >= 0 || pendingShot != null;
    }

    @Override public boolean canSeed() { return !recipe.lifePaid(); }

    @Override public boolean tutorLast(String name) {
        return !recipe.lifePaid() && name.equals(recipe.payoff());
    }

    @Override public boolean deployBeforeComplete(String name) {
        return recipe.lifePaid() ? recipe.source().equals(name) : !tutorLast(name);
    }

    @Override public boolean canSearch(ComboPilot pilot, ComboSetup.Position position) {
        var player = pilot.getPlayer();
        return canPursue(pilot, position) && (!recipe.lifePaid()
                || (player.canDraw() && player.getCardsIn(ZoneType.Library).size() >= 3));
    }

    @Override public boolean movesReservedHost(SpellAbility ability) {
        return ability.getApi() == ApiType.Draw && !ability.isSpell()
                && recipe.source().equals(ability.getHostCard().getName()) && selfTuckingDraw(ability);
    }

    boolean isLookSource(Card card) { return recipe.source().equals(card.getName()); }

    private static boolean canPursueLifeLine(Player player) {
        return LifeRecastPayoff.hasLifeToStart(player, 0) && player.canGainLife() && ComboSetup.castRestriction(player) == null;
    }

    private boolean canUseLine(Player player) {
        return recipe.lifePaid() ? canPursueLifeLine(player) : ComboSetup.castRestriction(player) == null;
    }

    SpellAbility saveThreatenedTop(ComboPilot pilot) {
        var player = pilot.getPlayer();
        var stack = player.getGame().getStack();
        if (stack.isEmpty() || stack.isFrozen() || stack.isSplitSecondOnStack()) return null;
        var threat = stack.peekAbility();
        if (!player.getOpponents().contains(threat.getActivatingPlayer())) return null;
        for (var effect = threat; effect != null; effect = effect.getSubAbility()) {
            if (!effect.usesTargeting() || !removesFromBattlefield(effect)) continue;
            for (var card : effect.getTargets().getTargetCards()) {
                if (card.getController() != player || !card.isInZone(ZoneType.Battlefield)
                        || !recipe.source().equals(card.getName())) continue;
                var draw = checkedDraw(card, player);
                if (draw != null) return draw;
            }
        }
        return null;
    }

    private static boolean removesFromBattlefield(SpellAbility effect) {
        if (effect.getApi() == ApiType.Destroy) return true;
        if (effect.getApi() != ApiType.ChangeZone || !"Battlefield".equals(effect.getParam("Origin"))) return false;
        return switch (effect.getParamOrDefault("Destination", "")) {
            case "Graveyard", "Exile", "Library" -> true;
            default -> false;
        };
    }

    @Override
    public ComboPilot.Kind actionKind(SpellAbility ability) {
        var accessKind = access == null ? null : access.kind(ability);
        if (accessKind != null) return accessKind;
        if (ability.getApi() == ApiType.DealDamage && !ability.isSpell()) return ComboPilot.Kind.RECAST_PAYOFF;
        if (!ability.isSpell()) return ability.getApi() == ApiType.Attach ? ComboPilot.Kind.RECAST_ATTACH
                : ComboPilot.Kind.RECAST_DRAW;
        return ability.getHostCard().isInZone(ZoneType.Library) ? ComboPilot.Kind.RECAST_CAST
                : ComboPilot.Kind.RECAST_DEPLOY;
    }

    @Override
    public boolean canPursue(ComboPilot pilot, ComboSetup.Position position) {
        var player = pilot.getPlayer();
        if (!canUseLine(player)) return false;
        var source = position.visible(recipe.source());
        var permission = position.visible(recipe.permission());
        var discount = position.visible(recipe.discount());
        return player.getCardsIn(ZoneType.Library).size() > 1
                && (source == null || drawAbility(source) != null)
                && (permission == null || permissionShape(permission, false))
                && (discount == null || supportShape(discount, false));
    }

    @Override public boolean canDeployNow(ComboPilot pilot) {
        var player = pilot.getPlayer();
        return attemptedTurn != player.getGame().getPhaseHandler().getTurn() && ComboSetup.castRestriction(player) == null;
    }

    boolean supportsStockFirstTutor() { return recipe.supportsStockFirstTutor(); }

    String sourceName() { return recipe.source(); }

    // Library permission is useful on its own. The damage outlet is worth
    // assembling only after the permission is installed and both supports are available.
    String developmentTarget(ComboSetup.Position position, boolean install) {
        var board = position.board();
        if (!board.containsKey(recipe.permission())) {
            return install || !position.hand().containsKey(recipe.permission()) ? recipe.permission() : null;
        }
        if ((install ? board.get(recipe.source()) : position.visible(recipe.source())) == null) return recipe.source();
        if ((install ? board.get(recipe.discount()) : position.visible(recipe.discount())) == null) return recipe.discount();
        return (install ? board.get(recipe.payoff()) : position.visible(recipe.payoff())) == null ? recipe.payoff() : null;
    }

    int developmentRank(String name) {
        if (name.equals(recipe.payoff())) return 3;
        return name.equals(recipe.permission()) ? 2 : 1;
    }

    RecastAccess.Offer prepareDevelopment(ComboPilot pilot, ComboSetup.Position position, String target) {
        return access.development(this, pilot, position, target);
    }

    SpellAbility commitDevelopment(ComboPilot pilot, ComboSetup.Position position, RecastAccess.Offer offer) {
        var action = access.commit(position, offer);
        pilot.reportRecipe(setupId(), offer.kind(), action.getHostCard().getName());
        return action;
    }

    String stockFirstMissing(ComboPilot pilot, ComboSetup.Position position, boolean afterSearch) {
        if (!supportsStockFirstTutor() || continuing() || !canDeployNow(pilot)) return null;
        String missing = null;
        for (String name : deploymentOrder) {
            if (position.board().containsKey(name)) continue;
            if (missing != null || (!afterSearch && position.hand().containsKey(name))) return null;
            missing = name;
        }
        return missing;
    }

    @Override public boolean canRecover(ComboSetup.Position position, Card buried) {
        return access != null && deploymentOrder.contains(buried.getName()) && RecastAccess.hasRecovery(position, buried);
    }

    String accessTarget(Map<String, Card> board) {
        String missing = null;
        for (String name : deploymentOrder) {
            if (board.containsKey(name)) continue;
            if (name.equals(recipe.payoff()) && missing != null) break;
            if (missing != null) return null;
            missing = name;
        }
        return missing;
    }

    @Override public ComboSetup.Move accessMove(ComboPilot pilot, ComboSetup.Position position) {
        return access != null && !continuing() && canDeployNow(pilot) && access.next(this, pilot, position) != null
                ? ComboSetup.Move.ADVANCE : ComboSetup.Move.NONE;
    }

    Card reserveForWhir(SpellAbility ability) { return access == null ? null : access.reserveForWhir(ability); }

    boolean ownsAccessSearch(SpellAbility ability) { return access != null && access.ownsSearch(ability); }

    Card selectAccessTarget(ComboPilot pilot, CardCollectionView choices) {
        return access.select(this, pilot, choices);
    }

    boolean canFinishWith(ComboPilot pilot, ComboSetup.Position position, Card missing, int librarySpent) {
        return canFinishWith(pilot, position, missing, null, librarySpent);
    }

    boolean canFinishWith(ComboPilot pilot, ComboSetup.Position position, Card acquired, Card held, int librarySpent) {
        var player = position.player();
        var board = position.board();
        var source = projectedPiece(recipe.source(), board, acquired, held);
        var permission = projectedPiece(recipe.permission(), board, acquired, held);
        var discount = projectedPiece(recipe.discount(), board, acquired, held);
        var battery = projectedPiece(recipe.payoff(), board, acquired, held);
        boolean newSource = source != board.get(recipe.source());
        boolean newPermission = permission != board.get(recipe.permission());
        boolean newDiscount = discount != board.get(recipe.discount());
        if (source == null || permission == null || discount == null) {
            recordMissingEngine(pilot, source, permission, discount);
            return false;
        }
        if (battery == null) return reject(pilot, MISSING_PAYOFF, recipe.payoff());
        if (!LifeRecastPayoff.supports(battery) || (newPermission && permission.hasKeyword(Keyword.RECONFIGURE))
                || !supportShape(discount, !newDiscount)
                || permission.getStaticAbilities().stream().noneMatch(sa -> permissionShape(sa, !newPermission)
                        && java.util.Arrays.stream(sa.getParam("Affected").split(",")).anyMatch(QUOTABLE_TOP_TYPES::contains))) {
            return reject(pilot, UNSUPPORTED_FINISH, acquired.getName());
        }
        int reduction = newDiscount ? printedArtifactDiscount(discount) : 0;
        if (!projectsFree(source, player, reduction)) return reject(pilot, RECAST_NOT_FREE, source.getName());

        var phases = player.getGame().getPhaseHandler();
        int capacity = Math.min(LifeRecastPayoff.MAX_DRAWS - drawsUsed(phases.getTurn()), pilot.freeRecastCapacity(librarySpent));
        // Previous end-step casts don't contribute after the next turn begins.
        int casts = phases.getPlayerTurn() == player ? LifeRecastPayoff.castCount(player) : 0;
        boolean canDraw = newSource ? source.getOwner() == player && !source.isCreature() && drawAbility(source) != null && player.canDraw()
                : checkedDraw(source, player) != null;
        int projected = canDraw ? LifeRecastPayoff.projectedShots(battery, player, capacity, 0, casts) : 0;
        if (canFinishTable(pilot, battery, projected, phases.getTurn())) return true;
        if (!canDraw) return reject(pilot, DRAW_UNAVAILABLE, source.getName());
        return false;
    }

    private static Card projectedPiece(String name, Map<String, Card> board, Card acquired, Card held) {
        if (name == null) return null;
        if (name.equals(acquired.getName())) return acquired;
        return held != null && name.equals(held.getName()) ? held : board.get(name);
    }

    int nextDiscount(Card acquired, Card held, Player player) {
        if (!held.isArtifact() || !recipe.discount().equals(acquired.getName())) return 0;
        // A minimum cost applies after reductions. Don't subtract a projected reduction from an already-clamped quote.
        for (var card : player.getGame().getCardsIn(List.of(ZoneType.Battlefield, ZoneType.Command))) {
            if (!card.isPhasedOut() && card.getStaticAbilities().stream().anyMatch(sa -> sa.checkConditions(StaticAbilityMode.SetCost))) {
                return 0;
            }
        }
        return printedArtifactDiscount(acquired);
    }

    ManaCost searchFinishCost(ComboPilot pilot, ComboSetup.Position position, Card missing) {
        if (!canFinishWith(pilot, position, missing, missing.isInZone(ZoneType.Hand) ? 0 : 1)) return null;
        var player = position.player();
        for (var original : missing.getSpells()) {
            if (!original.isBasicSpell() || original.usesTargeting() || original.costHasManaX() || original.getSubAbility() != null) continue;
            var cost = fixedManaCost(original.copy(player), player);
            if (cost != null && ManaBudget.Price.of(cost) != null) return cost;
        }
        return null;
    }

    private static int printedArtifactDiscount(Card discount) {
        // The forecast needs an unconditional artifact-spell discount as soon as
        // the search target resolves. The actual recast still checks Forge's cost.
        return discount.getStaticAbilities().stream().filter(sa -> discountShape(sa, false)
                && "Artifact".equals(sa.getParam("ValidCard")) && "Spell".equals(sa.getParam("Type"))
                && "You".equals(sa.getParam("Activator")) && PRINTED_ARTIFACT_DISCOUNT.containsAll(sa.getMapParams().keySet()))
                .mapToInt(sa -> Integer.parseInt(sa.getParam("Amount"))).sum();
    }

    @Override public ComboSetup.Move executableMove(ComboPilot pilot, ComboSetup.Position position) {
        var player = pilot.getPlayer();
        int turn = player.getGame().getPhaseHandler().getTurn();
        if (!canDeployNow(pilot) && (!canPromote(turn) || ComboSetup.castRestriction(player) != null)) return ComboSetup.Move.NONE;
        var board = position.board();
        var source = board.get(recipe.source());
        var permission = board.get(recipe.permission());
        var discount = board.get(recipe.discount());
        if (source == null || permission == null || discount == null) return ComboSetup.Move.NONE;
        if (active(permission, discount)) {
            var battery = payoffOnBoard(board);
            if (battery != null && shotTurn != turn) {
                int projected = projectedShots(pilot, source, battery, LifeRecastPayoff.MAX_DRAWS - drawsUsed(turn), false);
                if (shotFunded(battery, player, projected, turn) && LifeRecastPayoff.lethalShot(battery, player) != null) {
                    return ComboSetup.Move.EXECUTE;
                }
                if (projected > 0) return ComboSetup.Move.EXECUTE;
            }
            return attemptedTurn != turn && !recipe.lifePaid() && pilot.freeRecastCapacity() > 0 && projectsFree(source, player)
                    && checkedDraw(source, player) != null ? ComboSetup.Move.EXECUTE : ComboSetup.Move.NONE;
        }
        return attemptedTurn != turn && !recipe.lifePaid() && !permissionShape(permission, true) && projectsFree(source, player)
                && reconfigure(pilot, permission, discount, board, turn) != null
                ? ComboSetup.Move.ADVANCE : ComboSetup.Move.NONE;
    }

    @Override public SpellAbility chooseStockFirst(ComboPilot pilot, ComboSetup.Position position, boolean idle) {
        if (recipe.payoff() == null || (!idle && !continuing())) return null;
        return chooseAction(pilot, position, true);
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        return chooseAction(pilot, null, false);
    }

    private SpellAbility chooseAction(ComboPilot pilot, ComboSetup.Position position, boolean stockFirst) {
        var player = pilot.getPlayer();
        var game = player.getGame();
        var phases = game.getPhaseHandler();
        int turn = phases.getTurn();
        var stack = game.getStack();
        if (shotTurn != turn || !pilot.isOwnMain() || (shots > 0 && phases.getPhase() != phase)) pendingShot = null;
        if (!pilot.isOwnMain() || turn != attemptedTurn || phases.getPhase() != phase) cardId = -1;
        if (!pilot.isOwnMain() || stack.isFrozen() || stack.hasSimultaneousStackEntries()) return null;
        if (!stack.isEmpty()) {
            for (var entry : stack) {
                var sa = entry.getSpellAbility();
                if (pendingShot != null && !ManaLoopEvidence.matches(sa, pendingShot.ability().getId())) pendingShot = null;
                // Cast triggers are part of recasting. Wait for them and verify
                // the actual Top, permission, and payment before the next draw.
                if (!ManaLoopEvidence.matches(sa, waiting) && !(recasting && sa.isTrigger()
                        && sa.getActivatingPlayer() == player && (!recipe.lifePaid()
                        || (recipe.discount().equals(sa.getHostCard().getName()) && LifeRecastPayoff.gainTrigger(sa))))) {
                    cardId = -1;
                }
            }
            return null;
        }

        var board = position == null ? ManaLoopPilot.battlefield(player) : position.board();
        var source = board.get(recipe.source());
        var permission = board.get(recipe.permission());
        var discount = board.get(recipe.discount());
        var battery = payoffOnBoard(board);
        boolean incomplete = source == null || permission == null || discount == null;
        boolean engineReady = !incomplete && active(permission, discount);
        boolean mayAccess = access != null && !continuing() && attemptedTurn != turn
                && (incomplete || (!engineReady && battery == null));
        if (stockFirst && !continuing() && incomplete && !mayAccess) {
            recordMissingEngine(pilot, source, permission, discount);
            return null;
        }
        var restriction = ComboSetup.castRestriction(player);
        if (restriction != null) {
            reject(pilot, CAST_RESTRICTION, restriction.getName());
            return abandon();
        }
        if (mayAccess) {
            var current = position == null ? new ComboSetup.Position(player, board) : position;
            if (canPursue(pilot, current)) {
                var step = access.choose(this, pilot, current);
                if (step != null) return step;
            }
        }
        if (stockFirst && cardId < 0 && pendingShot == null && incomplete) {
            recordMissingEngine(pilot, source, permission, discount);
            return null;
        }
        boolean continueShots = pendingShot != null && pendingShot.target().hasLost()
                && pilot.recastPayoffResolved(pendingShot);
        pendingShot = null;
        if (cardId >= 0) {
            if (recasting) {
                int spent = libraryBefore - player.getZone(ZoneType.Library).size();
                if (source == null || source.getId() != cardId
                        || !pilot.confirmRecastCycle(waiting, spent, !recipe.lifePaid())) return abandon();
                if (recipe.lifePaid() && (spent != 1 || LifeRecastPayoff.castCount(player) != castCountBefore + 1
                        || player.getLife() != (long) lifeBeforeCast + castCountBefore)) return abandon();
                draws++;
            } else {
                if (!active(permission, discount) || !player.canDraw() || (stockFirst && battery == null)) return abandon();
                var library = player.getCardsIn(ZoneType.Library);
                if (library.size() != libraryBefore || player.getNumDrawnThisTurn() != cardsDrawnBefore + 1) {
                    return abandon();
                }
                Card top = library.get(0);
                // Only inspect the identity after checking the rules-granted visibility.
                if (!top.mayPlayerLook(player) || top.getId() != cardId || !top.getName().equals(recipe.source())) {
                    return abandon();
                }
                var cast = recast(top, permission, player);
                if (cast == null) {
                    reject(pilot, RECAST_UNAVAILABLE, top.getName());
                    return abandon();
                }
                lifeBeforeCast = player.getLife();
                if (recipe.lifePaid()) castCountBefore = LifeRecastPayoff.castCount(player);
                recasting = true;
                waiting = cast.getId();
                pilot.watchRecast(recipe.plan().id(), cast);
                return cast;
            }
        }

        int used = drawsUsed(turn);
        boolean promoting = canPromote(turn);
        if (engineReady && battery == null && access != null && (attemptedTurn != turn || promoting)) {
            var current = position == null ? new ComboSetup.Position(player, board) : position;
            if (canPursue(pilot, current)) {
                var action = access.choosePayoff(this, pilot, current, recipe.payoff(), stockFirst || promoting);
                if (action != null) {
                    // Suspend any verified probe while the payoff action resolves.
                    // Keep the draw budget and revalidate the finish at the next priority.
                    abandon();
                    return action;
                }
            }
        }
        boolean startingPayoff = battery != null && promoting && cardId < 0;
        int projectedShots = 0;
        if (battery != null && engineReady
                && (continueShots || (shotTurn != turn && (cardId >= 0 || attemptedTurn != turn || startingPayoff)))) {
            if (!continueShots) {
                projectedShots = projectedShots(pilot, source, battery, LifeRecastPayoff.MAX_DRAWS - used,
                        stockFirst || startingPayoff);
            }
            if ((stockFirst || startingPayoff) && !canFinishTable(pilot, battery, projectedShots, turn)) return abandon();
            if (shotFunded(battery, player, projectedShots, turn)) {
                var shot = LifeRecastPayoff.lethalShot(battery, player);
                if (shot == null) return abandon();
                shots = shotTurn == turn ? shots + 1 : 1;
                shotTurn = turn;
                draws = used;
                attemptedTurn = turn;
                phase = phases.getPhase();
                abandon();
                pendingShot = shot;
                pilot.watchRecastPayoff(plan().id(), shot);
                return shot.ability();
            }
        }
        if (stockFirst && projectedShots == 0) {
            if (!engineReady) reject(pilot, INACTIVE_ENGINE, recipe.permission());
            else if (battery == null) reject(pilot, MISSING_PAYOFF, recipe.payoff());
            return abandon();
        }
        int maxDraws = recipe.lifePaid() || projectedShots > 0 ? LifeRecastPayoff.MAX_DRAWS : MAX_DRAWS;
        if (used >= maxDraws) return abandon();
        if (cardId < 0 && attemptedTurn == turn && !startingPayoff) return null;
        var draw = !engineReady || !(recipe.lifePaid()
                ? projectedShots > 0
                : pilot.freeRecastCapacity() > 0 && projectsFree(source, player))
                ? null : checkedDraw(source, player);
        if (draw == null) {
            if (cardId >= 0 || stockFirst) return abandon();
            if (!recipe.lifePaid() && source != null && permission != null && discount != null
                    && !permissionShape(permission, true) && projectsFree(source, player)) {
                var attach = reconfigure(pilot, permission, discount, board, turn);
                if (attach != null) {
                    attachTurn = turn;
                    return attach;
                }
            }
            return pilot.deploy(this, board);
        }
        draws = used;
        if (battery != null) payoffDrawTurn = turn;
        attemptedTurn = turn;
        phase = phases.getPhase();
        cardId = source.getId();
        libraryBefore = player.getCardsIn(ZoneType.Library).size();
        cardsDrawnBefore = player.getNumDrawnThisTurn();
        recasting = false;
        waiting = draw.getId();
        return draw;
    }

    private int drawsUsed(int turn) {
        return attemptedTurn == turn ? draws : 0;
    }

    private boolean canPromote(int turn) {
        return access != null && drawsUsed(turn) > 0 && payoffDrawTurn != turn && shotTurn != turn;
    }

    private Card payoffOnBoard(java.util.Map<String, Card> board) {
        var name = recipe.payoff();
        return name == null ? null : board.get(name);
    }

    private int projectedShots(ComboPilot pilot, Card source, Card battery, int drawsLeft, boolean trace) {
        var player = pilot.getPlayer();
        int capacity = recipe.lifePaid() ? player.getZone(ZoneType.Library).size() - 1 : pilot.freeRecastCapacity();
        PilotProgress.RecastRejectionKind unavailable = capacity <= 0 || drawsLeft <= 0 ? DRAW_BUDGET_EXHAUSTED
                : checkedDraw(source, player) == null ? DRAW_UNAVAILABLE
                : !recipe.lifePaid() && !projectsFree(source, player) ? RECAST_NOT_FREE : null;
        if (unavailable != null) {
            if (trace) reject(pilot, unavailable, source.getName());
            return 0;
        }
        return LifeRecastPayoff.projectedShots(battery, player, Math.min(drawsLeft, capacity),
                recipe.lifePaid() ? LifeRecastPayoff.CAST_LIFE : 0);
    }

    private boolean canFinishTable(ComboPilot pilot, Card battery, int projected, int turn) {
        var player = pilot.getPlayer();
        int needed = LifeRecastPayoff.tableShots(battery, player);
        if (needed <= 0) return reject(pilot, NO_LETHAL_TABLE_TARGETS, battery.getName());
        if (needed > (shotTurn == turn ? 3 - shots : 3)) return reject(pilot, SHOT_BUDGET_EXHAUSTED, battery.getName());
        return needed <= Math.max(projected, LifeRecastPayoff.fundedShots(battery, player))
                || reject(pilot, INSUFFICIENT_TABLE_LIFE, battery.getName());
    }

    private void recordMissingEngine(ComboPilot pilot, Card source, Card permission, Card discount) {
        if (source == null) reject(pilot, MISSING_ENGINE_PIECE, recipe.source());
        if (permission == null) reject(pilot, MISSING_ENGINE_PIECE, recipe.permission());
        if (discount == null) reject(pilot, MISSING_ENGINE_PIECE, recipe.discount());
    }

    private boolean reject(ComboPilot pilot, PilotProgress.RecastRejectionKind kind, String card) {
        pilot.reportRecastRejection(plan(), kind, card);
        return false;
    }

    private boolean shotFunded(Card discount, Player player, int projected, int turn) {
        int funded = LifeRecastPayoff.fundedShots(discount, player);
        return funded > 0 && funded >= projected && (shotTurn != turn || shots < 3);
    }

    private SpellAbility reconfigure(ComboPilot pilot, Card permission, Card discount,
                                     java.util.Map<String, Card> board, int turn) {
        // Only steer a native reconfigure attachment needed by the configured permission.
        if (attachTurn == turn || permission.isEquipping() || !permission.hasKeyword(Keyword.RECONFIGURE)
                || !permissionShape(permission, false)) return null;
        var original = ManaLoopPilot.find(permission, ApiType.Attach);
        if (original == null || original.getSubAbility() != null || !original.usesTargeting()
                || !"Creature.YouCtrl+Other".equals(original.getParam("ValidTgts"))) return null;
        var player = pilot.getPlayer();
        // Prefer the already-required creature. Otherwise choose a stable legal target.
        var options = new CardCollection();
        if (discount.isCreature()) options.add(discount);
        for (var card : board.values()) {
            if (card != discount && card != permission && card.isCreature()) options.add(card);
        }
        for (var card : options) {
            var ability = original.copy(player);
            if (!ability.canTarget(card)) continue;
            ability.resetTargets();
            ability.getTargets().add(card);
            if (!ability.isTargetNumberValid() || !ability.canPlay()
                    || !ability.checkRestrictions(permission, player) || !pilot.canPay(ability)) continue;
            return ability;
        }
        return null;
    }

    private SpellAbility abandon() {
        cardId = -1;
        waiting = -1;
        return null;
    }

    private boolean active(Card permission, Card discount) {
        return permission != null && discount != null && permissionShape(permission, true) && supportShape(discount, true);
    }

    private boolean permissionShape(Card card, boolean active) {
        return card.getStaticAbilities().stream().anyMatch(sa -> permissionShape(sa, active));
    }

    private boolean permissionShape(StaticAbility sa, boolean active) {
        return "True".equals(sa.getParam("MayPlay")) && "Library".equals(sa.getParam("AffectedZone"))
                && sa.getParamOrDefault("Affected", "").contains("TopLibrary+YouCtrl")
                && (recipe.lifePaid() ? "PayLife<ConvertedManaCost>".equals(sa.getParam("MayPlayAltManaCost"))
                    : !sa.hasParam("MayPlayAltManaCost")) && !sa.hasParam("MayPlayWithoutManaCost")
                && (!active || sa.checkConditions(StaticAbilityMode.Continuous));
    }

    private boolean supportShape(Card card, boolean active) {
        return recipe.lifePaid() ? LifeRecastPayoff.supports(card) : discountShape(card, active);
    }

    private static boolean discountShape(Card card, boolean active) {
        return card.getStaticAbilities().stream().anyMatch(sa -> discountShape(sa, active));
    }

    private static boolean discountShape(StaticAbility sa, boolean active) {
        return "ReduceCost".equals(sa.getParam("Mode")) && sa.getParamOrDefault("Amount", "").matches("[1-9]")
                && (!active || sa.checkConditions(StaticAbilityMode.ReduceCost));
    }

    private static SpellAbility drawAbility(Card source) {
        var draw = ManaLoopPilot.find(source, ApiType.Draw);
        return draw != null && selfTuckingDraw(draw) ? draw : null;
    }

    private static boolean selfTuckingDraw(SpellAbility draw) {
        var source = draw.getHostCard();
        if (draw.usesTargeting() || !draw.getMapParams().keySet().stream().allMatch(DRAW_PARAMS::contains)
                || !source.isArtifact() || source.getManaCost().getGenericCost() != 1 || !source.getManaCost().isPureGeneric()
                || !"You".equals(draw.getParamOrDefault("Defined", "You"))
                || !"1".equals(draw.getParamOrDefault("NumCards", "1"))
                || draw.getPayCosts().getCostParts().size() != 1 || !(draw.getPayCosts().getCostParts().get(0) instanceof CostTap)) {
            return false;
        }
        var back = draw.getSubAbility();
        return back != null && back.getApi() == ApiType.ChangeZone && back.getSubAbility() == null
                && !back.usesTargeting() && back.getMapParams().keySet().stream().allMatch(RETURN_PARAMS::contains)
                && "Self".equals(back.getParam("Defined")) && "Battlefield".equals(back.getParam("Origin"))
                && "Library".equals(back.getParam("Destination")) && "0".equals(back.getParam("LibraryPosition"));
    }

    private static SpellAbility checkedDraw(Card card, Player player) {
        var original = drawAbility(card);
        if (original == null || card.getOwner() != player || !player.canDraw()
                || player.getCardsIn(ZoneType.Library).size() < 2) return null;
        var draw = original.copy(player);
        if (!draw.canPlay() || !draw.checkRestrictions(card, player)) return null;
        var cost = CostAdjustment.adjust(draw.getPayCosts(), draw, true);
        if (!cost.hasTapCost()) return null;
        var mana = new ManaCostBeingPaid(cost.getTotalMana());
        CostAdjustment.adjust(mana, draw, player, null, true, false);
        return mana.isPaid() ? draw : null;
    }

    private SpellAbility recast(Card card, Card permission, Player player) {
        for (var original : card.getSpells()) {
            if (!original.isBasicSpell() || original.usesTargeting() || original.getSubAbility() != null) continue;
            for (var option : GameActionUtil.getAlternativeCosts(original.copy(player), player, false)) {
                if (!(option instanceof Spell spell) || spell.getMayPlay() == null
                        || spell.getMayPlay().getHostCard() != permission
                        || !(recipe.lifePaid() ? LifeRecastPayoff.canPay(spell, player, LifeRecastPayoff.CAST_LIFE)
                            : free(spell, player))) continue;
                if (ComboPilot.castAllowed(spell, player)) return spell;
            }
        }
        return null;
    }

    private static boolean free(SpellAbility spell, Player player) {
        var payable = adjustedMana(spell, player);
        return payable != null && payable.isPaid();
    }

    private static ManaCost fixedManaCost(SpellAbility spell, Player player) {
        var payable = adjustedMana(spell, player);
        // Forge's empty payment iterator represents no printed cost, not {0}.
        return payable == null ? null : payable.isPaid() ? ManaCost.ZERO : payable.toManaCost();
    }

    private static ManaCostBeingPaid adjustedMana(SpellAbility spell, Player player) {
        var cost = CostAdjustment.adjust(spell.getPayCosts(), spell, true);
        if (!cost.isOnlyManaCost()) return null;
        var payable = new ManaCostBeingPaid(cost.getTotalMana());
        CostAdjustment.adjust(payable, spell, player, null, true, false);
        return payable;
    }

    private static boolean projectsFree(Card card, Player player) {
        return projectsFree(card, player, 0);
    }

    private static boolean projectsFree(Card card, Player player, int newDiscount) {
        for (var original : card.getSpells()) {
            if (!original.isBasicSpell() || original.usesTargeting() || original.getSubAbility() != null) continue;
            var cost = adjustedMana(original.copy(player), player);
            if (cost == null) continue;
            if (cost.isPaid()) return true;
            if (newDiscount > 0 && cost.getGenericManaAmount() <= newDiscount && cost.toManaCost().isPureGeneric()) return true;
        }
        return false;
    }

}
