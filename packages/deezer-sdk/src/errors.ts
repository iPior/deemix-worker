export class DeezerError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DeezerError";
	}
}

export class WrongLicense extends DeezerError {
	format: string;

	constructor(format: string) {
		super("Your account cannot request this track format");
		this.name = "WrongLicense";
		this.format = /^(FLAC|MP3_320|MP4_RA[123])$/.test(format) ? format : "unknown";
	}
}

export class WrongGeolocation extends DeezerError {
	country?: string;

	constructor(country?: string) {
		super("The track is unavailable in your country");
		this.name = "WrongGeolocation";
		this.country = country && /^[A-Z]{2}$/.test(country) ? country : undefined;
	}
}

// APIError
export class APIError extends DeezerError {
	constructor(message: string) {
		super(message);
		this.name = "APIError";
	}
}
export class ItemsLimitExceededException extends APIError {
	constructor(message: string) {
		super(message);
		this.name = "ItemsLimitExceededException";
	}
}
export class PermissionException extends APIError {
	constructor(message: string) {
		super(message);
		this.name = "PermissionException";
	}
}
export class InvalidTokenException extends APIError {
	constructor(message: string) {
		super(message);
		this.name = "InvalidTokenException";
	}
}
export class WrongParameterException extends APIError {
	constructor(message: string) {
		super(message);
		this.name = "WrongParameterException";
	}
}
export class MissingParameterException extends APIError {
	constructor(message: string) {
		super(message);
		this.name = "MissingParameterException";
	}
}
export class InvalidQueryException extends APIError {
	constructor(message: string) {
		super(message);
		this.name = "InvalidQueryException";
	}
}
export class DataException extends APIError {
	constructor(message: string) {
		super(message);
		this.name = "DataException";
	}
}
export class IndividualAccountChangedNotAllowedException extends APIError {
	constructor(message: string) {
		super(message);
		this.name = "IndividualAccountChangedNotAllowedException";
	}
}
export class GWAPIError extends DeezerError {
	constructor() {
		super("Track unavailable on Deezer");
		this.name = "GWAPIError";
	}
}
