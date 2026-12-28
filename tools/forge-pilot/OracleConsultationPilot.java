package companion.forgepilot;

import forge.StaticData;
import forge.card.ICardFace;
import forge.card.mana.ManaCost;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.player.Player;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbilityMode;
import forge.game.zone.ZoneType;

import java.util.Collection;
import java.util.List;
import java.util.function.Predicate;

/** Execute Oracle plus Consultation. Tutor policy is shared by all registered lines. */
final class OracleConsultationPilot implements ComboLine {
    static final String ORACLE = "Thassa's Oracle";
    static final String CONSULTATION = "Demonic Consultation";
    static final ComboPlan PLAN = new ComboPlan("oracle-consultation", List.of(
            new ComboPlan.Piece(ORACLE, false), new ComboPlan.Piece(CONSULTATION, false)));

    private final String absentName;
    private int oracleAttemptTurn = -1;
    private int oracleCardId = -1;
    private int consultationAttemptTurn = -1;
    private int consultationSpellId = -1;

    OracleConsultationPilot(String absentName) {
        this.absentName = absentName;
    }

    @Override
    public ComboPlan plan() {
        return PLAN;
    }

    @Override
    public boolean mayAssemble(ComboPilot pilot) {
        return namedFace() != null && pilot.getPlayer().getCardsIn(ZoneType.Library).size() > 2;
    }

    @Override public SpellAbility chooseStockFirst(ComboPilot pilot, ComboSetup.Position position, boolean idle) {
        return chooseAction(pilot, true);
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        return chooseAction(pilot, false);
    }

    private SpellAbility chooseAction(ComboPilot pilot, boolean stockFirst) {
        Player player = pilot.getPlayer();
        var game = player.getGame();
        var phase = game.getPhaseHandler();
        if (!mayAssemble(pilot)) return null;

        int turn = phase.getTurn();
        var top = game.getStack().peek();
        if (top != null) {
            SpellAbility ability = top.getSpellAbility();
            if (stockFirst && (oracleAttemptTurn != turn || ability.getHostCard().getId() != oracleCardId
                    || game.getStack().size() != 1)) return null;
            // Never empty the library in response to the Oracle spell itself, or another player's trigger.
            if (consultationAttemptTurn == turn || ability.getActivatingPlayer() != player
                    || !ability.isTrigger() || ability.getApi() != ApiType.Dig
                    || !ability.getHostCard().getName().equals(ORACLE)) {
                return null;
            }
            SpellAbility consultation = pilot.castableFromHand(CONSULTATION);
            if (consultation != null) {
                consultationAttemptTurn = turn;
                consultationSpellId = consultation.getId();
            }
            return consultation;
        }

        if (oracleAttemptTurn != turn && pilot.isOwnMain() && hasBasicManaReserve(player, List.of())
                && pilot.castableFromHand(CONSULTATION) != null) {
            SpellAbility oracle = pilot.castableFromHand(ORACLE);
            if (oracle != null && (!stockFirst || safeOpening(player))) {
                // Cap each override at one offer per turn, including if Forge rolls back payment.
                oracleAttemptTurn = turn;
                oracleCardId = oracle.getHostCard().getId();
                return oracle;
            }
        }
        return null;
    }

    String stockFirstMissing(ComboPilot pilot, ComboSetup.Position position) {
        var player = position.player();
        if (!mayAssemble(pilot) || oracleAttemptTurn == player.getGame().getPhaseHandler().getTurn()
                || !hasBasicManaReserve(player, List.of()) || !safeOpening(player)) return null;
        boolean oracle = position.hand().containsKey(ORACLE);
        boolean consultation = position.hand().containsKey(CONSULTATION);
        return oracle == consultation ? null : oracle ? CONSULTATION : ORACLE;
    }

    static ManaCost comboMana() {
        var cards = StaticData.instance().getCommonCards();
        return ManaCost.combine(cards.getFaceByName(ORACLE).getManaCost(), cards.getFaceByName(CONSULTATION).getManaCost());
    }

    private static boolean safeOpening(Player player) {
        return ComboSetup.castRestriction(player) == null
                && player.getGame().getCardsIn(List.of(ZoneType.Battlefield, ZoneType.Command)).stream()
                .filter(card -> !card.isPhasedOut()).noneMatch(card -> card.getStaticAbilities().stream()
                        .anyMatch(ability -> ability.checkConditions(StaticAbilityMode.DisableTriggers)));
    }

    static boolean hasBasicManaReserve(Player player, Collection<Card> spent) {
        // Deliberately narrow preflight: separate basic sources for U U and B.
        // Recheck actual casting restrictions and payment before each spell.
        int islands = 0;
        int swamps = 0;
        for (Card card : player.getCardsIn(ZoneType.Battlefield)) {
            if (card.isTapped() || card.isPhasedOut() || spent.contains(card)) continue;
            if (card.getName().equals("Island")) islands++;
            if (card.getName().equals("Swamp")) swamps++;
        }
        return islands >= 2 && swamps >= 1;
    }

    private ICardFace namedFace() {
        return StaticData.instance().getCommonCards().getFaceByName(absentName);
    }

    @Override
    public String chooseCardName(ComboPilot pilot, SpellAbility ability, Predicate<ICardFace> allowed) {
        Player player = pilot.getPlayer();
        var game = player.getGame();
        if (consultationAttemptTurn == game.getPhaseHandler().getTurn()
                && ability == game.getStack().getResolvingAbility()
                && ability.getActivatingPlayer() == player && ability.getApi() == ApiType.NameCard
                && ability.getId() == consultationSpellId
                && ability.getHostCard().getName().equals(CONSULTATION)) {
            consultationSpellId = -1;
            ICardFace face = namedFace();
            if (face != null && allowed.test(face)) {
                return face.getName();
            }
        }
        return null;
    }
}
