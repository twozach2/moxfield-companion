package companion.forgepilot;

import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.player.Player;
import forge.game.spellability.SpellAbility;
import forge.game.zone.ZoneType;

import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/** Mana-specific setup checks; tutor and deployment arbitration live in ComboSetup. */
final class ManaLoopAssembly implements ComboSetup.Coordinated {
    private final ManaLoopRecipe recipe;
    private final List<String> order;

    ManaLoopAssembly(ManaLoopRecipe recipe) {
        this.recipe = recipe;
        order = recipe.deploymentOrder();
    }

    ManaLoopRecipe recipe() { return recipe; }

    @Override public String setupId() { return recipe.id(); }
    @Override public ComboSetup.TutorProfile tutorProfile() { return ComboSetup.TutorProfile.MANA_LOOP; }
    @Override public List<String> deploymentOrder() { return order; }
    // Do not offer the same card again that turn for a different mana recipe.
    @Override public Object deploymentScope() { return ManaLoopAssembly.class; }

    @Override public boolean tutorLast(String name) { return recipe.payoff().equals(name); }

    String stockFirstMissing(ComboPilot pilot, ComboSetup.Position position, boolean afterSearch) {
        var board = position.board();
        String missing = null;
        for (String name : order) {
            if (board.containsKey(name) || (name.equals(recipe.payoff())
                    && ManaLoopPilot.availablePayoff(recipe, position) != null)) continue;
            if (missing != null || position.commander(this, name) != null
                    || (position.hand().containsKey(name) && !afterSearch)) return null;
            missing = name;
        }
        return missing != null && canPursue(pilot, position) ? missing : null;
    }

    @Override public boolean canRecover(ComboSetup.Position position, Card buried) {
        return (recipe.usesEnginePiece(buried.getName()) || recipe.payoff().equals(buried.getName()))
                && ManaLoopRecovery.hasRoute(position, buried);
    }

    @Override public boolean commandSupport(String name) { return recipe.supports().contains(name); }

    @Override public boolean readyFromHand(Card card) {
        return recipe.payoff().equals(card.getName()) && CounterDamagePayoff.needsFunding(card);
    }

    @Override public boolean movesReservedHost(SpellAbility ability) {
        var card = ability.getHostCard();
        if (!recipe.payoff().equals(card.getName())) return false;
        // Leave the X cast to the executor, which can fund a real payoff.
        if (ability.isSpell()) return card.isInZone(ZoneType.Hand) && readyFromHand(card);
        if (ability.getApi() != ApiType.DealDamage || card.getLethalDamage() > 1
                || CounterDamagePayoff.shotShape(card) == null) return false;
        // Paying the last point of toughness would lose the piece before resolution.
        var opponents = ability.getActivatingPlayer().getOpponents();
        if (opponents.size() != 1) return true;
        var opponent = opponents.get(0);
        return opponent.getLife() != 1 || !ability.isTargeting(opponent);
    }

    @Override public boolean readyFromGraveyard(ComboPilot pilot, Card card) {
        return recipe.payoff().equals(card.getName()) && CounterDamagePayoff.fundableFromGraveyard(card, pilot.getPlayer());
    }

    @Override public Card reserveMana(ComboSetup.Position position) {
        if (!recipe.hasEngine(position.board().keySet()) || (position.visible(recipe.payoff()) == null
                && ManaLoopPilot.availablePayoff(recipe, position) == null)) return null;
        return position.board().get(recipe.producer());
    }

    @Override public boolean deployBeforeComplete(String name) {
        // A producer or support can help before the line is assembled. An untap Aura or payoff waits.
        return recipe.producer().equals(name) || recipe.supports().contains(name);
    }

    @Override public boolean canPursue(ComboPilot pilot, ComboSetup.Position position) {
        var producer = position.visible(recipe.producer());
        var untapper = position.visible(recipe.untapper());
        var payoff = position.visible(recipe.payoff());
        boolean self = recipe.producer().equals(recipe.untapper());
        if (producer != null && !ManaLoopPilot.supportsProducer(producer)) return false;
        if (untapper != null && !ManaLoopPilot.supportsUntapper(untapper, self)) return false;
        if (payoff != null && !ManaLoopPilot.supportsPayoff(payoff)) return false;
        if (!self && position.board().containsKey(recipe.untapper()) && untapper.getEnchantingCard() != producer) return false;
        for (String name : order) {
            Card visible = position.visible(name);
            if (visible == null) visible = position.commander(this, name);
            if (visible != null && (!visible.isPermanent() || (visible.isAura() && !name.equals(recipe.untapper())))) {
                return false;
            }
        }
        return true;
    }

    @Override public SpellAbility prepareDeployment(ComboPilot pilot, ComboSetup.Position position, Card card) {
        if (card.getName().equals(recipe.payoff()) && CounterDamagePayoff.needsFunding(card)) return null;
        if (!card.isAura()) return ComboSetup.Coordinated.super.prepareDeployment(pilot, position, card);
        Card attachTo = position.board().get(recipe.producer());
        return attachTo == null ? null : pilot.castableFromHand(card, attachTo);
    }

    @Override public void onDeploymentOffered(ComboPilot pilot, SpellAbility cast, boolean partial) {
        pilot.watchDeployment(recipe, cast, cast.getTargetCard());
        pilot.reportRecipe(setupId(), partial ? ComboPilot.Kind.LOOP_ENGINE_DEPLOY : ComboPilot.Kind.LOOP_DEPLOY,
                cast.getHostCard().getName());
    }

    static Map<String, Card> hand(Player player) {
        var cards = new TreeMap<String, Card>();
        for (Card card : player.getCardsIn(ZoneType.Hand)) {
            cards.merge(card.getName(), card, (a, b) -> a.getId() < b.getId() ? a : b);
        }
        return cards;
    }
}
