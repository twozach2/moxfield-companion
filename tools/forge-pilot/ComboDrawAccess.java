package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.ai.ComputerUtilCost;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CounterEnumType;
import forge.game.event.GameEventCardChangeZone;
import forge.game.spellability.SpellAbility;
import forge.game.trigger.TriggerType;
import forge.game.zone.ZoneType;

import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** Native draw access for a viable, incomplete combo line. */
final class ComboDrawAccess {
    static final String SOURCE = "The One Ring";

    private Boolean inDeck;
    private int castTurn = -1;
    private final Set<Integer> offeredCasts = new HashSet<>();
    private int activationTurn = -1;
    private ComboPilot observer;
    private int drawAbility;
    private String drawPlan;
    private List<String> missingPieces = List.of();

    boolean canFindSource(ComboSetup.Position position) {
        var player = position.player();
        if (inDeck == null) {
            inDeck = player.getRegisteredPlayer().getDeck().getMain().toNameLookup().containsKey(SOURCE);
        }
        return inDeck && player.getLife() > 1 && player.canDraw()
                && player.getZone(ZoneType.Library).size() > 1
                && position.visible(SOURCE) == null && !position.graveyard().containsKey(SOURCE)
                && !position.isFaceUpInExile(SOURCE);
    }

    SpellAbility prepare(ComboPilot pilot, ComboSetup.Position position) {
        var player = position.player();
        int turn = player.getGame().getPhaseHandler().getTurn();
        int library = player.getCardsIn(ZoneType.Library).size();
        if (library <= 1 || !player.canDraw()) return null;
        var ring = position.board().get(SOURCE);
        if (ring != null && activationTurn != turn && !ring.isTapped()) {
            int draws = ring.getCounters(CounterEnumType.BURDEN) + 1;
            if (player.getLife() > draws && library > draws && player.canDraw(draws)) {
                var activation = prepareRing(pilot, ring);
                if (activation != null) return activation;
            }
        }
        SpellAbility best = null;
        int lowest = Integer.MAX_VALUE;
        for (var card : position.hand().values()) {
            int mana = card.getCMC();
            if (mana >= lowest || (castTurn == turn && offeredCasts.contains(card.getId()))) continue;
            if (SOURCE.equals(card.getName()) ? player.getLife() <= 1 : !drawsFromOpponentSpells(card)) continue;
            var cast = pilot.castableFromHand(card, null);
            if (cast != null) {
                best = cast;
                lowest = mana;
            }
        }
        return best;
    }

    private static boolean drawsFromOpponentSpells(Card card) {
        if (!card.isPermanent()) return false;
        for (var trigger : card.getTriggers()) {
            if (trigger.getMode() != TriggerType.SpellCast) continue;
            var who = trigger.getParam("ValidActivatingPlayer");
            var draw = trigger.getOverridingAbility();
            if (("Opponent".equals(who) || "Player.Opponent".equals(who))
                    && draw != null && draw.getApi() == ApiType.Draw && !draw.usesTargeting()
                    && "You".equals(draw.getParam("Defined")) && "1".equals(draw.getParam("NumCards"))
                    && "TriggeredActivator".equals(draw.getParam("UnlessPayer")) && draw.getSubAbility() == null) return true;
        }
        return false;
    }

    private static SpellAbility prepareRing(ComboPilot pilot, Card ring) {
        var player = pilot.getPlayer();
        for (var original : ring.getSpellAbilities()) {
            var draw = original.getSubAbility();
            if (!original.isActivatedAbility() || original.usesTargeting() || original.getApi() != ApiType.PutCounter
                    || !"Self".equals(original.getParam("Defined")) || !"BURDEN".equals(original.getParam("CounterType"))
                    || !"1".equals(original.getParam("CounterNum")) || draw == null || draw.getApi() != ApiType.Draw
                    || !"You".equals(draw.getParam("Defined")) || !"X".equals(draw.getParam("NumCards"))
                    || draw.getSubAbility() != null || !"T".equals(original.getParam("Cost"))) continue;
            var action = original.copy(player);
            if (action.canPlay() && action.checkRestrictions(ring, player)
                    && ComputerUtilCost.canPayCost(action, player, false) && pilot.canPay(action)) return action;
        }
        return null;
    }

    SpellAbility offer(ComboPilot pilot, String plan, List<String> pieces, SpellAbility action) {
        int turn = pilot.getPlayer().getGame().getPhaseHandler().getTurn();
        if (action.isSpell()) {
            if (castTurn != turn) {
                castTurn = turn;
                offeredCasts.clear();
            }
            var card = action.getHostCard();
            offeredCasts.add(card.getId());
            pilot.reportRecipe(plan, ComboPilot.Kind.PLAN_DRAW_DEPLOY, card.getName());
        } else {
            if (observer == null) {
                observer = pilot;
                pilot.getPlayer().getGame().subscribeToEvents(this);
            }
            activationTurn = turn;
            drawAbility = action.getId();
            drawPlan = plan;
            missingPieces = pieces;
            pilot.reportRecipe(plan, ComboPilot.Kind.PLAN_DRAW_ACTIVATE, SOURCE);
        }
        return action;
    }

    @Subscribe public void onCardChangeZone(GameEventCardChangeZone event) {
        String name = event.card().getName();
        if (!missingPieces.contains(name) || event.from() == null
                || event.from().zoneType() != ZoneType.Library || event.to() == null || event.to().zoneType() != ZoneType.Hand
                || event.to().player() == null || event.to().player().getId() != observer.getPlayer().getId()) return;
        var resolving = observer.getPlayer().getGame().getStack().getResolvingAbility();
        if (resolving != null && ManaLoopEvidence.matches(resolving, drawAbility)) {
            observer.reportRecipe(drawPlan, ComboPilot.Kind.PLAN_DRAW_FOUND, name);
        }
    }
}
