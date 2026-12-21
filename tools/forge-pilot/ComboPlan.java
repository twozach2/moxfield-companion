package companion.forgepilot;

import java.util.List;
import java.util.Set;

/** The assembly requirements of a reviewed execution line. No hidden zones are inputs. */
record ComboPlan(String id, List<Piece> pieces) {
    ComboPlan {
        pieces = List.copyOf(pieces);
        if (id.isBlank() || pieces.size() < 2
                || pieces.stream().map(Piece::name).distinct().count() != pieces.size()) {
            throw new IllegalArgumentException("a combo needs an ID and at least two distinct pieces");
        }
    }

    record Piece(String name, boolean usableFromBattlefield) {}

    boolean isInDeck(Set<String> deckNames) {
        return pieces.stream().allMatch(piece -> deckNames.contains(piece.name()));
    }

    /** Return a target only when exactly one piece is missing. */
    String missingPiece(Set<String> hand, Set<String> battlefield) {
        String missing = null;
        for (Piece piece : pieces) {
            if (hand.contains(piece.name())
                    || (piece.usableFromBattlefield() && battlefield.contains(piece.name()))) {
                continue;
            }
            if (missing != null) return null;
            missing = piece.name();
        }
        return missing;
    }
}
