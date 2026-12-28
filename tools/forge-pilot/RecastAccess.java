package companion.forgepilot;

import forge.StaticData;
import forge.ai.ComputerUtilCost;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CardCollectionView;
import forge.game.cost.CostTap;
import forge.game.player.Player;
import forge.game.spellability.Spell;
import forge.game.spellability.SpellAbility;
import forge.game.zone.ZoneType;

import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** Complete a free-recast engine through actions not represented by hand-to-board deployment. */
final class RecastAccess {
    private static final String RECLAMATION = "Sevinne's Reclamation";
    private static final String WHIR = "Whir of Invention";

    private enum Stage { FINISH, PARTIAL, DEVELOP }
    private record Target(String name, Card held) {}
    private record Search(int abilityId, Target target, boolean finish, Card reserved) {}
    record Offer(SpellAbility action, ComboPilot.Kind kind, Card held, Search search) {}

    private Search search;
    private Card deferred;
    private SpellAbility offered;
    private ComboPilot.Kind offerKind;
    private int turn = -1;
    private final Set<Integer> attempted = new HashSet<>();

    static boolean hasRecovery(ComboSetup.Position position, Card card) {
        return (card.isArtifact() && (position.board().containsKey(ManaLoopRecovery.EMRY)
                || ComboPilot.hasNormalGraveyardCastPermission(card, position.player())))
                || (card.isPermanent() && card.getCMC() <= 3 && position.hand().containsKey(RECLAMATION));
    }

    SpellAbility choose(TopRecastLine line, ComboPilot pilot, ComboSetup.Position position) {
        return commit(position, next(line, pilot, position));
    }

    SpellAbility choosePayoff(TopRecastLine line, ComboPilot pilot, ComboSetup.Position position, String name, boolean finishOnly) {
        var held = position.hand().get(name);
        if (held != null) return commit(position, prepareHeld(line, pilot, position, held, finishOnly));
        var access = prepare(line, pilot, position, new Target(name, null), finishOnly ? Stage.FINISH : Stage.PARTIAL);
        if (access != null) return commit(position, access);
        if (pilot.stockFirst() || position.graveyard().containsKey(name) || position.isFaceUpInExile(name)) return null;
        var tutor = pilot.fundedRecastTutor(line, position, name);
        return tutor == null ? null : commit(position, new Offer(tutor, ComboPilot.Kind.OFFER_TUTOR, null, null));
    }

    Offer development(TopRecastLine line, ComboPilot pilot, ComboSetup.Position position, String name) {
        var held = position.hand().get(name);
        return held != null ? prepareHeld(line, pilot, position, held, false)
                : prepare(line, pilot, position, new Target(name, null), Stage.DEVELOP);
    }

    SpellAbility commit(ComboSetup.Position position, Offer offer) {
        if (offer == null) return null;
        int currentTurn = position.player().getGame().getPhaseHandler().getTurn();
        if (turn != currentTurn) {
            attempted.clear();
            turn = currentTurn;
        }
        offered = offer.action();
        offerKind = offer.kind();
        search = offer.search();
        deferred = offer.held();
        attempted.add(offered.getHostCard().getId());
        return offered;
    }

    Offer next(TopRecastLine line, ComboPilot pilot, ComboSetup.Position position) {
        if (pilot.stockFirst()) {
            var missing = line.stockFirstMissing(pilot, position, true);
            var held = missing == null ? null : position.hand().get(missing);
            if (held != null) return prepareHeld(line, pilot, position, held, true);
        } else if (deferred != null && turn == position.player().getGame().getPhaseHandler().getTurn()
                && deferred == position.hand().get(deferred.getName())) {
            var offer = prepareHeld(line, pilot, position, deferred, true);
            if (offer != null) return offer;
        }
        var target = finishTarget(line, position);
        if (target != null && (pilot.stockFirst() || target.held() != null)) {
            var offer = prepare(line, pilot, position, target, Stage.FINISH);
            if (offer != null) return offer;
        }
        if (pilot.stockFirst()) return null;
        target = partialTarget(line, position);
        return target == null ? null : prepare(line, pilot, position, target, Stage.PARTIAL);
    }

    private Offer prepareHeld(TopRecastLine line, ComboPilot pilot, ComboSetup.Position position, Card held, boolean finishOnly) {
        var player = position.player();
        if (alreadyTried(player, held) || (finishOnly && !line.canFinishWith(pilot, position, held, 0))) return null;
        var cast = fixedPermanentCast(held, player);
        if (cast == null || !ComboPilot.castAllowed(cast, player)) {
            pilot.reportRecastRejection(line.plan(), PilotProgress.RecastRejectionKind.UNAVAILABLE_ACCESS, held.getName());
            return null;
        }
        if (!ComboSetup.fundsWithout(player, cast, position.board().get(line.sourceName()))) {
            pilot.reportRecastRejection(line.plan(), PilotProgress.RecastRejectionKind.UNPAYABLE_ACCESS, held.getName());
            return null;
        }
        return new Offer(cast, ComboPilot.Kind.RECAST_DEPLOY, null, null);
    }

    private boolean alreadyTried(Player player, Card card) {
        return turn == player.getGame().getPhaseHandler().getTurn() && attempted.contains(card.getId());
    }

    private static Target finishTarget(TopRecastLine line, ComboSetup.Position position) {
        String missing = null;
        Card held = null;
        for (var name : line.deploymentOrder()) {
            if (position.board().containsKey(name)) continue;
            var card = position.hand().get(name);
            if (card != null && held == null) held = card;
            else if (card == null && missing == null) missing = name;
            else return null;
        }
        return missing == null ? null : new Target(missing, held);
    }

    private static Target partialTarget(TopRecastLine line, ComboSetup.Position position) {
        String missing = line.accessTarget(position.board());
        return missing == null || position.hand().containsKey(missing) ? null : new Target(missing, null);
    }

    private Offer prepare(TopRecastLine line, ComboPilot pilot, ComboSetup.Position position, Target target, Stage stage) {
        boolean finish = stage == Stage.FINISH;
        var player = position.player();
        var source = position.board().get(line.sourceName());
        var reserved = finish ? source : null;
        var heldCast = target.held() == null ? null : fixedPermanentCast(target.held(), player);
        if (target.held() != null && (heldCast == null || !ComboPilot.castAllowed(heldCast, player))) return null;
        var library = player.getCardsIn(ZoneType.Library);
        if (!library.isEmpty()) {
            var top = library.get(0);
            if (top.mayPlayerLook(player) && top.getOwner() == player && top.getName().equals(target.name())
                    && !alreadyTried(player, top) && finishes(line, pilot, position, target, top, finish, 1)) {
                var cast = pilot.castableThroughPermission(top, reserved);
                if (cast != null && fundsFollowUp(line, player, cast, heldCast, top, reserved, null)) {
                    return new Offer(cast, ComboPilot.Kind.RECAST_DEPLOY, target.held(), null);
                }
            }
        }
        var buried = position.graveyard().get(target.name());
        if (buried != null) {
            if (!finishes(line, pilot, position, target, buried, finish, 0)) return null;
            var cast = buried.isArtifact() && !alreadyTried(player, buried) ? pilot.castableThroughPermission(buried, reserved) : null;
            if (cast != null && fundsFollowUp(line, player, cast, heldCast, buried, reserved, null)) {
                return new Offer(cast, ComboPilot.Kind.RECAST_DEPLOY, target.held(), null);
            }
            var emry = position.board().get(ManaLoopRecovery.EMRY);
            if (emry != null && !alreadyTried(player, emry) && buried.isArtifact()
                    && !ComboPilot.hasNormalGraveyardCastPermission(buried, player)) {
                var activation = ManaLoopRecovery.grantArtifactCast(pilot, emry, buried);
                var recoveredCast = activation == null ? null : fixedPermanentCast(buried, player);
                // The activation spends no mana, but don't count Emry as a mana source after its tap cost.
                if (recoveredCast != null && activation.getPayCosts().getCostParts().size() == 1
                        && activation.getPayCosts().getCostParts().get(0) instanceof CostTap
                        && (heldCast == null ? ComboSetup.fundsDeployment(player, recoveredCast, reservedCards(reserved, emry), 0)
                            : fundsFollowUp(line, player, recoveredCast, heldCast, buried, reserved, emry))) {
                    return new Offer(activation, ComboPilot.Kind.RECAST_RECOVERY, target.held(), null);
                }
            }
            var reclamation = position.hand().get(RECLAMATION);
            if (reclamation != null && !alreadyTried(player, reclamation)) {
                var action = pilot.castableFromHand(reclamation, ApiType.ChangeZone, buried);
                if (action != null && moveShape(action, ZoneType.Graveyard)
                        && (heldCast == null ? ComboSetup.fundsWithout(player, action, reserved)
                            : fundsFollowUp(line, player, action, heldCast, buried, reserved, null))) {
                    return new Offer(action, ComboPilot.Kind.RECAST_RECOVERY, target.held(), null);
                }
            }
            return null;
        }
        // Forge's X-payment probe can change stock's later play even if the
        // search isn't offered. Only quote Whir for the existing combo paths.
        if (stage == Stage.DEVELOP || library.isEmpty()) return null;
        var whir = position.hand().get(WHIR);
        if (whir == null || alreadyTried(player, whir) || position.isFaceUpInExile(target.name()) || ComboSetup.searchBlocked(player)) return null;
        var face = StaticData.instance().getCommonCards().getFaceByName(target.name());
        if (face == null || !face.getType().isArtifact() || face.getManaCost().countX() != 0) return null;
        var preview = finish ? ComboSetup.previewCard(player, target.name()) : null;
        if (finish && (preview == null || !finishes(line, pilot, position, target, preview, true, 1))) return null;
        for (var original : whir.getSpells()) {
            if (!isWhirSearch(original) || !(original.copy(player) instanceof Spell spell)) continue;
            spell.setXManaCostPaid(face.getManaCost().getCMC());
            if (!ComboPilot.castAllowed(spell, player)) continue;
            var binding = new Search(spell.getId(), target, finish, source);
            // Use the same native improvise candidates in the quote and real payment.
            var previous = search;
            search = binding;
            try {
                if (ComputerUtilCost.canPayCost(spell, player, false)
                        && fundsFollowUp(line, player, spell, heldCast, preview, source, null)) {
                    return new Offer(spell, ComboPilot.Kind.OFFER_TUTOR, target.held(), binding);
                }
            } finally {
                search = previous;
            }
        }
        return null;
    }

    private static List<Card> reservedCards(Card source, Card tapped) {
        if (source == null) return tapped == null ? List.of() : List.of(tapped);
        return tapped == null ? List.of(source) : List.of(source, tapped);
    }

    static Spell fixedPermanentCast(Card card, Player player) {
        for (var original : card.getSpells()) {
            if (ComboPilot.fixedManaSpell(original) && original.copy(player) instanceof Spell cast) return cast;
        }
        return null;
    }

    private static boolean fundsFollowUp(TopRecastLine line, Player player, SpellAbility first, Spell held,
                                         Card acquired, Card reserved, Card tapped) {
        return held == null || ComboSetup.fundsOrderedCasts(player, first, held, reservedCards(reserved, tapped),
                line.nextDiscount(acquired, held.getHostCard(), player));
    }

    private static boolean finishes(TopRecastLine line, ComboPilot pilot, ComboSetup.Position position,
                                    Target target, Card acquired, boolean finish, int librarySpent) {
        return !finish || line.canFinishWith(pilot, position, acquired, target.held(), librarySpent);
    }

    boolean ownsSearch(SpellAbility ability) {
        return search != null && !ability.isCopied() && ManaLoopEvidence.matches(ability, search.abilityId());
    }

    Card reserveForWhir(SpellAbility ability) { return ownsSearch(ability) ? search.reserved() : null; }

    Card select(TopRecastLine line, ComboPilot pilot, CardCollectionView choices) {
        var binding = search;
        search = null;
        var target = binding.target();
        var player = pilot.getPlayer();
        var position = new ComboSetup.Position(player);
        var current = binding.finish() ? finishTarget(line, position) : partialTarget(line, position);
        if (!target.equals(current) || !line.canPursue(pilot, position)) return null;
        for (var card : choices) {
            if (card.getOwner() != player || !target.name().equals(card.getName())
                    || !finishes(line, pilot, position, target, card, binding.finish(), 1)) continue;
            if (target.held() == null) return card;
            var cast = fixedPermanentCast(target.held(), player);
            if (cast != null && ComboSetup.fundsDeployment(player, cast, reservedCards(binding.reserved(), null),
                    line.nextDiscount(card, target.held(), player))) return card;
        }
        return null;
    }

    ComboPilot.Kind kind(SpellAbility ability) { return offered == ability ? offerKind : null; }

    static boolean isWhirSearch(SpellAbility ability) {
        return ability.getHostCard().getName().equals(WHIR) && ability.isBasicSpell() && ability.costHasManaX()
                && !ability.usesTargeting() && moveShape(ability, ZoneType.Library) && ability.getSubAbility() == null
                && "Artifact.cmcLEX".equals(ability.getParam("ChangeType")) && "1".equals(ability.getParam("ChangeNum"));
    }

    private static boolean moveShape(SpellAbility ability, ZoneType origin) {
        return ability.getApi() == ApiType.ChangeZone && origin.name().equals(ability.getParam("Origin"))
                && "Battlefield".equals(ability.getParam("Destination"));
    }
}
