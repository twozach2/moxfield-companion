package companion.forgepilot;

import forge.ai.ComputerUtil;
import forge.ai.ComputerUtilCost;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.player.Player;
import forge.game.spellability.SpellAbility;
import forge.game.trigger.TriggerType;
import forge.game.trigger.WrappedAbility;
import forge.game.zone.ZoneType;

import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.function.Predicate;

/** Recover a missing recipe piece using the deck's real cards and Forge's current permissions. */
final class ManaLoopRecovery {
    static final String EMRY = "Emry, Lurker of the Loch";
    private static final String RUINS = "Academy Ruins";
    private static final String WITNESS = "Eternal Witness";
    private static final String SILAS = "Silas Renn, Seeker Adept";

    private record Piece(ManaLoopRecipe recipe, String name) {
        boolean allowed(String focus) { return focus == null || recipe.id().equals(focus); }
        boolean isPayoff() { return recipe.payoff().equals(name); }
    }
    private record Target(ManaLoopRecipe recipe, Card card) {}
    private enum Route { CAST, TO_LIBRARY, SETUP }
    private record Attempt(int sourceId, int targetId, Route route) {}

    record Offer(Piece piece, Card card, SpellAbility ability, Route route) {
        Attempt attempt() { return new Attempt(ability.getHostCard().getId(), card.getId(), route); }

        boolean putsOnTop() { return route == Route.TO_LIBRARY; }

        ComboSetup.Move rank(ComboSetup.Position position) {
            return piece.isPayoff() && piece.recipe().hasEngine(position.board().keySet())
                    ? ComboSetup.Move.RECOVER_PAYOFF : ComboSetup.Move.ADVANCE;
        }
    }

    private final List<Piece> pieces;
    private final Set<Attempt> attempts = new HashSet<>();
    private int attemptTurn = -1;

    ManaLoopRecovery(List<ManaLoopRecipe> recipes) {
        pieces = recipes.stream().flatMap(recipe -> recipe.deploymentOrder().stream()
                .map(name -> new Piece(recipe, name))).toList();
    }

    static boolean hasRoute(ComboSetup.Position position, Card buried) {
        return position.hand().containsKey(WITNESS) || (buried.isArtifact()
                && (position.visible(EMRY) != null || position.board().containsKey(SILAS)
                    || position.board().containsKey(RUINS) || ComboPilot.hasNormalGraveyardCastPermission(buried, position.player())));
    }

    Offer beforeDraw(ComboPilot pilot, ComboSetup.Position position, String focus) {
        var player = pilot.getPlayer();
        if (pieces.isEmpty() || position.graveyard().isEmpty() || !player.canDraw()) return null;
        int turn = player.getGame().getPhaseHandler().getTurn();
        var ruins = position.board().get(RUINS);
        if (ruins == null) return null;
        for (var piece : pieces) {
            if (!piece.allowed(focus)) continue;
            var offer = returnWithRuins(pilot, piece, ruins, missing(position, piece));
            if (available(offer, turn)) return offer;
        }
        return null;
    }

    Offer next(ComboPilot pilot, ComboSetup.Position position, String focus, boolean mayPutOnTop) {
        if (pieces.isEmpty() || position.graveyard().isEmpty()) return null;
        var player = pilot.getPlayer();
        int turn = player.getGame().getPhaseHandler().getTurn();
        for (var piece : pieces) {
            if (!piece.allowed(focus)) continue;
            Card card = missing(position, piece);
            // The mana-loop executor owns these casts and must set and fund X.
            if (card == null || !card.isArtifact() || CounterDamagePayoff.needsFunding(card)) continue;
            var spell = pilot.castableFromGraveyard(card);
            var offer = spell == null ? null : new Offer(piece, card, spell, Route.CAST);
            if (available(offer, turn)) return offer;
        }

        var emry = position.board().get(EMRY);
        var ruins = position.board().get(RUINS);
        for (var piece : pieces) {
            if (!piece.allowed(focus)) continue;
            Card card = missing(position, piece);
            if (card == null) continue;
            boolean canUsePermission = card.isArtifact() && wantsPermission(piece, card, position, player);
            if (emry != null && canUsePermission) {
                var action = grantArtifactCast(pilot, emry, card);
                var offer = action == null ? null : new Offer(piece, card, action, Route.SETUP);
                if (available(offer, turn)) return offer;
            }
            var witness = pilot.castableFromHand(WITNESS);
            var returnToHand = witness == null ? null : new Offer(piece, card, witness, Route.SETUP);
            if (available(returnToHand, turn)) return returnToHand;
            if (mayPutOnTop) {
                var putOnTop = returnWithRuins(pilot, piece, ruins, card);
                if (available(putOnTop, turn)) return putOnTop;
            }
            if (emry == null && canUsePermission) {
                var spell = pilot.castableFromHand(EMRY);
                var offer = spell == null ? null : new Offer(piece, card, spell, Route.SETUP);
                if (available(offer, turn)) return offer;
            }
        }
        return null;
    }

    private boolean available(Offer offer, int turn) {
        return offer != null && (attemptTurn != turn || !attempts.contains(offer.attempt()));
    }

    SpellAbility commit(ComboPilot pilot, Offer offer) {
        if (offer == null) return null;
        int turn = pilot.getPlayer().getGame().getPhaseHandler().getTurn();
        if (attemptTurn != turn) {
            attempts.clear();
            attemptTurn = turn;
        }
        attempts.add(offer.attempt());
        var recipe = offer.piece().recipe();
        var ability = offer.ability();
        if (offer.route() == Route.CAST) {
            pilot.reportRecipe(recipe.id(), ComboPilot.Kind.LOOP_RECOVERY_CAST, offer.card().getName());
            pilot.watchRecoveryCast(recipe, ability);
        } else {
            if (offer.route() == Route.TO_LIBRARY) pilot.watchRecovery(recipe, ability, offer.card(), ZoneType.Library);
            pilot.reportRecipe(recipe.id(), ComboPilot.Kind.LOOP_RECOVERY_OFFER, ability.getHostCard().getName());
        }
        return ability;
    }

    boolean stackTrigger(ComboPilot pilot, WrappedAbility trigger, String focus) {
        var player = pilot.getPlayer();
        if (pieces.isEmpty() || trigger.getActivatingPlayer() != player || trigger.isCopied()) return false;
        boolean witness = witnessReturn(trigger);
        var ability = trigger.getWrappedAbility();
        if (!witness && !(SILAS.equals(trigger.getHostCard().getName())
                && trigger.getTrigger().getMode() == TriggerType.DamageDone && castPermission(ability))) return false;
        var position = new ComboSetup.Position(player);
        var target = findTarget(position, focus, player, witness, ability::canTarget);
        if (target == null) return false;
        var previous = ability.getTargets();
        ability.resetTargets();
        ability.getTargets().add(target.card());
        if (!ability.isTargetNumberValid() || !ComputerUtil.playStack(trigger, player, player.getGame())) {
            ability.setTargets(previous);
            return false;
        }
        pilot.reportRecipe(target.recipe().id(), ComboPilot.Kind.LOOP_RECOVERY_TARGET, target.card().getName());
        if (witness) pilot.watchRecovery(target.recipe(), trigger, target.card(), ZoneType.Hand);
        return true;
    }

    boolean confirms(ComboPilot pilot, WrappedAbility ability, String focus) {
        var player = pilot.getPlayer();
        if (pieces.isEmpty() || !witnessReturn(ability) || ability.getDecider() != player) return false;
        var card = ability.getTargetCard();
        return card != null && findTarget(new ComboSetup.Position(player), focus, player, true, c -> c == card) != null;
    }

    private Target findTarget(ComboSetup.Position position, String focus, Player player, boolean toHand,
                              Predicate<Card> allowed) {
        for (var piece : pieces) {
            if (!piece.allowed(focus)) continue;
            Card card = missing(position, piece);
            if (card != null && (toHand || wantsPermission(piece, card, position, player)) && allowed.test(card)) {
                return new Target(piece.recipe(), card);
            }
        }
        return null;
    }

    private static boolean wantsPermission(Piece piece, Card card, ComboSetup.Position position, Player player) {
        return (!CounterDamagePayoff.needsFunding(card) || (piece.isPayoff()
                && piece.recipe().hasEngine(position.board().keySet()))) && !ComboPilot.hasNormalGraveyardCastPermission(card, player);
    }

    private static Card missing(ComboSetup.Position position, Piece piece) {
        var buried = position.graveyard().get(piece.name());
        return buried != null && position.visible(piece.name()) == null ? buried : null;
    }

    private static Offer returnWithRuins(ComboPilot pilot, Piece piece, Card ruins, Card card) {
        if (ruins == null || card == null || !card.isArtifact() || !pilot.getPlayer().canDraw()) return null;
        var action = activate(pilot, ruins, card, a -> moveFromGraveyard(a, ZoneType.Library));
        return action == null ? null : new Offer(piece, card, action, Route.TO_LIBRARY);
    }

    static SpellAbility grantArtifactCast(ComboPilot pilot, Card source, Card target) {
        return activate(pilot, source, target, ManaLoopRecovery::castPermission);
    }

    private static SpellAbility activate(ComboPilot pilot, Card source, Card target, Predicate<SpellAbility> shape) {
        var player = pilot.getPlayer();
        for (var original : source.getSpellAbilities()) {
            if (!original.isAbility() || original.isTrigger() || !shape.test(original)) continue;
            var action = original.copy(player);
            if (!action.canTarget(target)) continue;
            action.resetTargets();
            action.getTargets().add(target);
            if (action.isTargetNumberValid() && action.canPlay() && action.checkRestrictions(source, player)
                    && ComputerUtilCost.canPayCost(action, player, false)) return action;
        }
        return null;
    }

    private static boolean witnessReturn(WrappedAbility ability) {
        return WITNESS.equals(ability.getHostCard().getName()) && ability.getTrigger().getMode() == TriggerType.ChangesZone
                && moveFromGraveyard(ability.getWrappedAbility(), ZoneType.Hand);
    }

    private static boolean moveFromGraveyard(SpellAbility ability, ZoneType destination) {
        return ability.getApi() == ApiType.ChangeZone && ability.usesTargeting() && ability.getSubAbility() == null
                && "Graveyard".equals(ability.getParam("Origin")) && destination.name().equals(ability.getParam("Destination"));
    }

    private static boolean castPermission(SpellAbility ability) {
        return ability.getApi() == ApiType.Effect && ability.usesTargeting() && ability.getSubAbility() == null
                && "Graveyard".equals(ability.getParam("TgtZone")) && "Artifact.YouOwn".equals(ability.getParam("ValidTgts"))
                && "Targeted".equals(ability.getParam("RememberObjects")) && "STPlay".equals(ability.getParam("StaticAbilities"));
    }
}
