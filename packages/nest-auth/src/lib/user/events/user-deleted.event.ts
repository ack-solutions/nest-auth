import { NestAuthUser } from "../entities/user.entity";

export interface UserDeletedEventPayload {
    user: NestAuthUser;
    /**
     * `true` when the user was deleted inside a caller's transaction
     * (`deleteUser(id, manager)`), which is still open while listeners run. Do
     * not write to this user's rows on another connection: it would wait for the
     * transaction, which is waiting for the listener.
     */
    inTransaction?: boolean;
}

export class UserDeletedEvent {
    constructor(
        public readonly payload: UserDeletedEventPayload,
    ) { }
}
