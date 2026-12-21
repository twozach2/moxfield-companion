package companion.forgepilot;

import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.player.Player;
import forge.game.spellability.AbilityActivated;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbilityMode;
import forge.game.zone.ZoneType;

import java.util.List;

/** Deploy both artifacts and use Grindstone on a legal opponent while Painter is active. */
final class PainterGrindstoneLine implements ComboLine {
    static final String PAINTER = "Painter's Servant";
    static final String GRINDSTONE = "Grindstone";
    static final ComboPlan PLAN = new ComboPlan("painter-grindstone", List.of(
            new ComboPlan.Piece(PAINTER, true), new ComboPlan.Piece(GRINDSTONE, true)));

    private int painterOffer = -1;
    private int grindstoneOffer = -1;
    private int millOffer = -1;

    @Override
    public ComboPlan plan() {
        return PLAN;
    }

    @Override
    public SpellAbility chooseAction(ComboPilot pilot) {
        Player player = pilot.getPlayer();
        var game = player.getGame();
        if (!pilot.isOwnMain() || !game.getStack().isEmpty()) return null;

        int turn = game.getPhaseHandler().getTurn();
        Card painter = onBattlefield(player, PAINTER);
        Card grindstone = onBattlefield(player, GRINDSTONE);
        boolean painterActive = painter != null && hasActiveColorEffect(painter);
        if (painterActive && grindstone != null && millOffer != turn) {
            SpellAbility mill = legalMill(pilot, grindstone);
            if (mill != null) millOffer = turn;
            return mill;
        }

        var hand = pilot.namesIn(ZoneType.Hand);
        if (painter == null && painterOffer != turn && (grindstone != null || hand.contains(GRINDSTONE))) {
            SpellAbility cast = pilot.castableFromHand(PAINTER);
            if (cast != null) painterOffer = turn;
            return cast;
        }
        if (grindstone == null && grindstoneOffer != turn && painterActive) {
            SpellAbility cast = pilot.castableFromHand(GRINDSTONE);
            if (cast != null) grindstoneOffer = turn;
            return cast;
        }
        return null;
    }

    private static boolean hasActiveColorEffect(Card painter) {
        if (!painter.hasChosenColor()) return false;
        for (var ability : painter.getStaticAbilities()) {
            if ("ChosenColor".equals(ability.getParam("AddColor"))
                    && ability.checkConditions(StaticAbilityMode.Continuous)) return true;
        }
        return false;
    }

    private static Card onBattlefield(Player player, String name) {
        for (Card card : player.getCardsIn(ZoneType.Battlefield)) {
            if (card.getController() == player && !card.isPhasedOut() && card.getName().equals(name)) return card;
        }
        return null;
    }

    private static SpellAbility legalMill(ComboPilot pilot, Card grindstone) {
        Player player = pilot.getPlayer();
        for (SpellAbility original : grindstone.getSpellAbilities()) {
            if (original.getApi() != ApiType.Repeat || !original.usesTargeting()
                    || !(original.copy(player) instanceof AbilityActivated ability)) continue;
            if (!ability.canPlay() || !ability.checkRestrictions(grindstone, player)) continue;
            for (Player opponent : player.getOpponents()) {
                if (opponent.getCardsIn(ZoneType.Library).isEmpty() || !ability.canTarget(opponent)) continue;
                ability.getTargets().add(opponent);
                if (ability.isTargetNumberValid() && pilot.canPay(ability)) return ability;
                ability.resetTargets();
            }
        }
        return null;
    }
}
