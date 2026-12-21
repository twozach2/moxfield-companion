package companion.forgepilot;

import forge.game.card.Card;
import forge.game.player.Player;
import forge.game.spellability.SpellAbility;
import forge.game.zone.ZoneType;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.function.Consumer;

/** Reuse the recipe's card roles to advance a near-complete line, with no hidden-zone lookahead. */
final class ManaLoopAssembly {
    record TutorHint(ManaLoopRecipe recipe, String piece) {}

    private final List<ManaLoopRecipe> recipes;
    private final Consumer<ComboPilot.Decision> trace;
    private final Set<String> offers = new HashSet<>();
    private int offerTurn = -1;

    ManaLoopAssembly(List<ManaLoopRecipe> recipes, Consumer<ComboPilot.Decision> trace) {
        this.recipes = List.copyOf(recipes);
        this.trace = trace;
    }

    SpellAbility chooseDeployment(ComboPilot pilot) {
        if (recipes.isEmpty()) return null;
        Player player = pilot.getPlayer();
        int turn = player.getGame().getPhaseHandler().getTurn();
        if (turn != offerTurn) {
            offerTurn = turn;
            offers.clear();
        }
        var board = ManaLoopPilot.battlefield(player);
        var hand = hand(player);
        for (ManaLoopRecipe recipe : recipes) {
            if (!compatible(recipe, board, hand)
                    || recipe.deploymentOrder().stream().anyMatch(n -> !board.containsKey(n) && !hand.containsKey(n))) {
                continue;
            }
            for (String name : recipe.deploymentOrder()) {
                if (board.containsKey(name) || offers.contains(name)) continue;
                Card card = hand.get(name);
                // Let stock make land drops. The only targeted spells we steer are supported untap Auras.
                if (card.isLand()) continue;
                if (name.equals(recipe.payoff()) && CounterDamagePayoff.needsFundingInHand(card)) continue;
                Card attachTo = card.isAura() ? board.get(recipe.producer()) : null;
                if (card.isAura() && attachTo == null) continue;
                SpellAbility cast = pilot.castableFromHand(card, attachTo);
                if (cast == null) continue;
                offers.add(name);
                pilot.watchDeployment(recipe, cast, attachTo);
                trace.accept(new ComboPilot.Decision(recipe.id(), ComboPilot.Kind.LOOP_DEPLOY, name));
                return cast;
            }
        }
        return null;
    }

    TutorHint tutorHint(Player player) {
        if (recipes.isEmpty()) return null;
        var board = ManaLoopPilot.battlefield(player);
        var hand = hand(player);
        for (var recipe : recipes) {
            String missing = missingPiece(recipe, board, hand);
            if (missing != null) return new TutorHint(recipe, missing);
        }
        return null;
    }

    boolean stillMissing(TutorHint hint, Player player) {
        return hint.piece.equals(missingPiece(hint.recipe, ManaLoopPilot.battlefield(player), hand(player)));
    }

    private static String missingPiece(ManaLoopRecipe recipe, Map<String, Card> board, Map<String, Card> hand) {
        if (!compatible(recipe, board, hand)) return null;
        String missing = null;
        for (String name : recipe.deploymentOrder()) {
            if (board.containsKey(name) || hand.containsKey(name)) continue;
            if (missing != null) return null;
            missing = name;
        }
        return missing;
    }

    private static boolean compatible(ManaLoopRecipe recipe, Map<String, Card> board, Map<String, Card> hand) {
        var producer = visible(recipe.producer(), board, hand);
        var untapper = visible(recipe.untapper(), board, hand);
        var payoff = visible(recipe.payoff(), board, hand);
        boolean self = recipe.producer().equals(recipe.untapper());
        if (producer != null && !ManaLoopPilot.supportsProducer(producer)) return false;
        if (untapper != null && !ManaLoopPilot.supportsUntapper(untapper, self)) return false;
        if (payoff != null && !ManaLoopPilot.supportsPayoff(payoff)) return false;
        if (!self && board.containsKey(recipe.untapper()) && untapper.getEnchantingCard() != producer) return false;
        for (String name : recipe.deploymentOrder()) {
            Card visible = visible(name, board, hand);
            if (visible != null && (!visible.isPermanent() || (visible.isAura() && !name.equals(recipe.untapper())))) {
                return false;
            }
        }
        return true;
    }

    private static Card visible(String name, Map<String, Card> board, Map<String, Card> hand) {
        return board.getOrDefault(name, hand.get(name));
    }

    static Map<String, Card> hand(Player player) {
        var cards = new TreeMap<String, Card>();
        for (Card card : player.getCardsIn(ZoneType.Hand)) {
            cards.merge(card.getName(), card, (a, b) -> a.getId() < b.getId() ? a : b);
        }
        return cards;
    }
}
